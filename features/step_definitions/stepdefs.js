const { World } = require('./world');
const { Pool } = require('pg');
const { setWorldConstructor, setDefaultTimeout, Before, After, AfterAll, AfterStep } = require('@cucumber/cucumber');
const { valideer200Response, valideerProblemDetailsResponse } = require('./responseHelpers');
const { rollbackSqlStatements } = require('./postgresqlHelpers');
const { rollback } = require('./postgresqlHelpers-2');
const { resetGezagStubs } = require('./gezag-wiremock');
const fs = require('node:fs');
const { waitForLogLinesPerTraceId } = require('./containerLogHelpers');

setWorldConstructor(World);

// https://github.com/cucumber/cucumber-js/blob/main/docs/support_files/timeouts.md
// overschrijfbaar via CUCUMBER_STEP_TIMEOUT_MS, bijv. voor @skip-verify scenario's met een trage gezag API
setDefaultTimeout(Number(process.env.CUCUMBER_STEP_TIMEOUT_MS) || 30000);

function persoonAanduidingenVerwijderen(personen) {
    if(personen) {
        for (const persoon of personen) {
            delete persoon.id;
        }
    }
}

// Logging-scenario's gaan over de logregels; de response wordt daar niet gevalideerd.
After({tags: 'not @fout-case and not @logging'}, function({ pickle }) {
    // tijdelijk in dan stap toegevoegde persoon aanduiding verwijderen
    persoonAanduidingenVerwijderen(this.context.expected?.personen);

    valideer200Response(this.context, !pickle.tags.map((t) => t.name).includes('@valideer-volgorde'));
});

After({tags: '@fout-case and not @logging'}, function() {
    valideerProblemDetailsResponse(this.context);
});

AfterAll(async function() {
    if(globalThis.pool === undefined) {
        return;
    }

    globalThis.logger.debug(`end pool. Counts => total: ${globalThis.pool.totalCount}, idle: ${globalThis.pool.idleCount}, waiting: ${globalThis.pool.waitingCount}`);
    await globalThis.pool.end();
    globalThis.logger.debug(`pool ended. Counts => total: ${globalThis.pool.totalCount}, idle: ${globalThis.pool.idleCount}, waiting: ${globalThis.pool.waitingCount}`);
});

Before(async function({ pickle }) {
    this.context.requestIds = [];
    globalThis.scenario = {
        name: pickle.name,
        tags: pickle.tags.map((t) => t.name)
    };

    if(globalThis.logger === undefined) {
        globalThis.logger = this.context.logger;
        globalThis.logger.debug('set global logger');
    }

    if(globalThis.pool === undefined) {
        globalThis.logger.debug('create db pool');
        globalThis.pool = new Pool(this.context.sql.poolConfig);
        // Een idle verbinding die wordt verbroken (bijv. omdat de database wordt gestopt) mag het scenario niet laten falen.
        // De pool verwijdert de verbinding zelf; de volgende query maakt een nieuwe verbinding.
        globalThis.pool.on('error', (err) => globalThis.logger.info(`idle db-verbinding verbroken: ${err.message}`));
    }
    
    this.context.scenarioStart = new Date().toISOString();
    this.context.requestIds = [];

    this.context.baseUrl = this.context.apiUrl;

    const tags = pickle.tags.map((t) => t.name);
    this.context.isStapDocumentatieScenario = tags.includes('@stap-documentatie');
    this.context.isIntegratieScenario = tags.includes('@integratie');
    this.context.isDeprecatedScenario = tags.includes('@deprecated') || this.context.parameters.tagScenariosAsDeprecated ? this.context.parameters.tagScenariosAsDeprecated : false;
    this.context.isAllApiScenario = !tags.includes('@info-api') && !tags.includes('@data-api') && !tags.includes('@gezag-api');
    this.context.isInfoApiScenario = tags.includes('@info-api');
    this.context.isDataApiScenario = tags.includes('@data-api');
    this.context.isGezagApiScenario = tags.includes('@gezag-api');
    this.context.isAllApiAanroep = this.context.parameters.api !== 'info-api' && this.context.parameters.api !== 'data-api' && this.context.parameters.api !== 'gezag-api';
    this.context.isInfoApiAanroep = this.context.parameters.api === 'info-api';
    this.context.isDataApiAanroep = this.context.parameters.api === 'data-api';
    this.context.isGezagApiAanroep = this.context.parameters.api === 'gezag-api';

    globalThis.logger.info(`scenario '${pickle.name}' met tags ${JSON.stringify(tags)} (deprecated: ${this.context.isDeprecatedScenario})`);
});

AfterStep(function({ pickleStep }) {
    switch(pickleStep.type) {
        case 'Context':
        case 'Unknown':
            globalThis.logger.info(`Gegeven ${pickleStep.text}`, this.context.data);
            break;
        case 'Action':
            globalThis.logger.info(`Als ${pickleStep.text}`, {
                headers: this.context.response?.headers,
                body: this.context.response?.data
            });
            break;
        case 'Outcome':
            globalThis.logger.info(`Dan ${pickleStep.text}`, this.context.expected);
            break;
        default:
            globalThis.logger.info(`Unsupported type ${pickleStep.type}`);
            break;
    }
});

After(async function() {
    if (this.context.isStapDocumentatieScenario &&
        !this.context.isIntegratieScenario) {
        return;
    }

    await rollbackDbChanges(this.context, globalThis.pool);

    rollbackTempfiles(this.context);

    if (this.context.gezag !== undefined || this.context.gezagDelayInMs !== undefined) {
        await resetGezagStubs();
    }

    await assertExpectedLogLines(this.context, globalThis.logger, globalThis.scenario);
});

async function rollbackDbChanges(context, pool) {
    if (context.data) {
        await rollback(context.sql, context.data);
    }
    else {
        await rollbackSqlStatements(context.sql, context.sqlData, pool);
    }
}

function rollbackTempfiles(context) {
    if(context.downstreamApiResponseHeaders !== undefined){
        fs.writeFileSync(context.downstreamApiDataPath + '/response-headers.json', JSON.stringify({}, null, '\t'));
    }
    if(context.downstreamApiResponseBody !== undefined){
        fs.rmSync(context.downstreamApiDataPath + '/response-body.json');
    }
}

// per request worden 2 logregels gelogd: één met gemaskeerde PII gegevens en één zonder
const EXPECTED_LOG_LINES_PER_REQUEST = 2;
async function assertExpectedLogLines(context, logger, scenario) {
    if(!context.logContainerName || !context.requestIds?.length) {
        return;
    }

    let counts;
    try {
        counts = await waitForLogLinesPerTraceId(context.logContainerName, context.scenarioStart, context.requestIds, EXPECTED_LOG_LINES_PER_REQUEST);
    }
    catch(e) {
        logger.warn(`${scenario.name}. kan container log van '${context.logContainerName}' niet lezen: ${e.message}`);
        return;
    }

    for(const [requestId, count] of counts) {
        if(count !== EXPECTED_LOG_LINES_PER_REQUEST) {
            logger.warn(`${scenario.name}. request ${requestId}: ${count} logregels, verwacht ${EXPECTED_LOG_LINES_PER_REQUEST}`);
        }
    }
  }

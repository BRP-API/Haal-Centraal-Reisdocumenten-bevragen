const { Before, Then } = require('@cucumber/cucumber');
const should = require('chai').should();
const {
    filterOpLogType,
    geefVeld,
    heeftVeld,
    isEcsLogregel,
    leesAlleConsoleregels,
    legBeginstandVast,
    wachtOpNieuweLogregels,
    zoekLogbestandenInContainer,
    zoekLogVolumesInContainer
} = require('./logging');
const { waitForLogLinesPerTraceId } = require('./containerLogHelpers');

// Een JWT (zoals een Bearer access token) bestaat uit drie base64url-delen. Header en payload beginnen met 'eyJ' ('{"').
const ACCESS_TOKEN_PATROON = /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;

function getLoggingSettings(context) {
    const logging = context.logging;
    should.exist(logging, "geen 'logging' instellingen gevonden. Voeg deze toe aan het Cucumber profiel in cucumber.js");
    return logging;
}

Before({ tags: '@logging' }, function () {
    this.context.logBeginstand = legBeginstandVast(getLoggingSettings(this.context));
});

async function getNieuweLogregels(context) {
    if (context.nieuweLogregels === undefined) {
        context.nieuweLogregels = await wachtOpNieuweLogregels(getLoggingSettings(context), context.logBeginstand);
    }
    return context.nieuweLogregels;
}

function alsJson(waarde) {
    return JSON.stringify(waarde, undefined, '\t');
}

async function getConsoleregels(context, logType) {
    const nieuw = await getNieuweLogregels(context);
    const console = filterOpLogType(nieuw.console, logType);

    console.length.should.be.above(0, `geen nieuwe '${logType}' logregels op de console`);

    return console;
}

Then('bevat de {string} logregel de volgende velden', async function (logType, dataTable) {
    const velden = dataTable.hashes().map(rij => rij.veld);
    const console = await getConsoleregels(this.context, logType);

    const metAlleVelden = console.filter(regel => velden.every(veld => heeftVeld(regel, veld)));
    metAlleVelden.length.should.be.above(0,
        `geen enkele '${logType}' logregel op de console bevat de velden ${velden.join(', ')}\nconsole: ${alsJson(console)}`);
});

async function controleerGeenVelden(context, logType, velden) {
    const console = await getConsoleregels(context, logType);

    for (const veld of velden) {
        const metVeld = console.filter(regel => heeftVeld(regel, veld));
        metVeld.length.should.equal(0,
            `${metVeld.length} '${logType}' logregel(s) op de console bevatten het veld '${veld}'\nconsole: ${alsJson(metVeld)}`);
    }
}

Then('bevat de {string} logregel niet de volgende velden', async function (logType, dataTable) {
    await controleerGeenVelden(this.context, logType, dataTable.hashes().map(rij => rij.veld));
});

Then('bevatten de \'insecure\' en \'secure\' logregel niet de volgende velden', async function (dataTable) {
    const velden = dataTable.hashes().map(rij => rij.veld);
    for (const logType of ['insecure', 'secure']) {
        await controleerGeenVelden(this.context, logType, velden);
    }
});

// Zoekt een logregel waarin alle opgegeven velden de opgegeven waarde hebben. Getallen worden als tekst vergeleken.
async function controleerWaarden(context, logType, verwacht) {
    const console = await getConsoleregels(context, logType);

    const heeftWaarden = regel => verwacht.every(({ veld, waarde }) => {
        const werkelijk = geefVeld(regel, veld);
        return werkelijk !== undefined && werkelijk !== null && typeof werkelijk !== 'object' && String(werkelijk) === waarde;
    });
    console.some(heeftWaarden).should.equal(true,
        `geen enkele '${logType}' logregel op de console heeft de waarden ${alsJson(verwacht)}\n` +
        `gevonden: ${alsJson(console.map(regel => Object.fromEntries(verwacht.map(({ veld }) => [veld, geefVeld(regel, veld)]))))}`);
}

Then('hebben de \'insecure\' en \'secure\' logregel de volgende waarden', async function (dataTable) {
    const verwacht = dataTable.hashes();
    for (const logType of ['insecure', 'secure']) {
        await controleerWaarden(this.context, logType, verwacht);
    }
});

// 'metadata.meldingen' is een lijst; elke melding heeft een veld 'melding' met een tekst.
async function controleerMelding(context, logType, waarde) {
    const console = await getConsoleregels(context, logType);

    const meldingen = console
        .flatMap(regel => geefVeld(regel, 'metadata.meldingen') ?? [])
        .map(melding => melding?.melding)
        .filter(tekst => typeof tekst === 'string');
    meldingen.length.should.be.above(0,
        `geen enkele '${logType}' logregel op de console heeft een melding in metadata.meldingen\nconsole: ${alsJson(console)}`);
    meldingen.some(tekst => tekst.includes(waarde)).should.equal(true,
        `geen melding van een '${logType}' logregel heeft een tekst waarin '${waarde}' voorkomt\nmeldingen: ${meldingen.join('\n')}`);
}

Then('heeft de \'insecure\' en \'secure\' logregel een melding in metadata.meldingen met een tekst waarin {string} voorkomt', async function (waarde) {
    for (const logType of ['insecure', 'secure']) {
        await controleerMelding(this.context, logType, waarde);
    }
});

async function getConsoleregelsAlsTekst(context, logType) {
    const console = await getConsoleregels(context, logType);
    return console.map(regel => JSON.stringify(regel));
}

Then('bevat de {string} logregel de waarde {string}', async function (logType, waarde) {
    const regels = await getConsoleregelsAlsTekst(this.context, logType);

    regels.some(regel => regel.includes(waarde)).should.equal(true,
        `geen enkele '${logType}' logregel op de console bevat de waarde '${waarde}'\nconsole: ${regels.join('\n')}`);
});

Then('bevat de {string} logregel niet de waarde {string}', async function (logType, waarde) {
    const regels = await getConsoleregelsAlsTekst(this.context, logType);

    const metWaarde = regels.filter(regel => regel.includes(waarde));
    metWaarde.length.should.equal(0,
        `${metWaarde.length} '${logType}' logregel(s) op de console bevatten de waarde '${waarde}'\nconsole: ${metWaarde.join('\n')}`);
});

Then('bevat de {string} logregel geen access token', async function (logType) {
    const regels = await getConsoleregelsAlsTekst(this.context, logType);

    const metToken = regels.filter(regel => ACCESS_TOKEN_PATROON.test(regel));
    metToken.length.should.equal(0,
        `${metToken.length} '${logType}' logregel(s) op de console bevatten een access token\nconsole: ${metToken.join('\n')}`);
});

// Controleert ook dat er naast deze twee regels geen andere regels zijn geschreven.
Then('zijn er precies één \'insecure\' en één \'secure\' logregel geschreven', async function () {
    const nieuw = await getNieuweLogregels(this.context);

    for (const logType of ['insecure', 'secure']) {
        const regels = filterOpLogType(nieuw.console, logType);
        regels.length.should.equal(1,
            `aantal '${logType}' logregels op de console is ${regels.length}, verwacht 1\nconsole: ${nieuw.consoleRuw.join('\n')}`);
    }

    nieuw.consoleRuw.length.should.equal(2,
        `er zijn ${nieuw.consoleRuw.length} regels op de console geschreven, verwacht 2\nconsole: ${nieuw.consoleRuw.join('\n')}`);
});

Then('is elke regel op de console van de container een ECS-logregel', function () {
    const regels = leesAlleConsoleregels(getLoggingSettings(this.context).container);

    regels.length.should.be.above(0, 'geen regels op de console van de container');
    const geenEcs = regels.filter(regel => !isEcsLogregel(regel));
    geenEcs.length.should.equal(0,
        `${geenEcs.length} regel(s) op de console zijn geen ECS-logregel:\n${geenEcs.join('\n')}`);
});

Then('heeft de container geen logbestanden en geen log-volumes', function () {
    const container = getLoggingSettings(this.context).container;

    const volumes = zoekLogVolumesInContainer(container);
    volumes.length.should.equal(0, `de container heeft log-volumes: ${volumes.join(', ')}`);

    const bestanden = zoekLogbestandenInContainer(container);
    bestanden.length.should.equal(0, `de container heeft logbestanden aangemaakt: ${bestanden.join(', ')}`);
});

Then('zijn er {int} logregels met trace.id {string} gelogd', async function (aantal, traceId) {
    should.exist(this.context.logContainerName, 'geen logContainerName geconfigureerd');

    const counts = await waitForLogLinesPerTraceId(this.context.logContainerName, this.context.scenarioStart, [traceId], aantal);

    counts.get(traceId).should.equal(aantal, `aantal logregels met trace.id '${traceId}' in container log van '${this.context.logContainerName}'`);
});

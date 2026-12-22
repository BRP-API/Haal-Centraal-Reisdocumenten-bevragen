const { After, Given } = require('@cucumber/cucumber');
const { setTimeout: sleep } = require('node:timers/promises');
const should = require('chai').should();
const { startContainer, startContainerEnWachtOpHealthy, stopContainer } = require('./logging');

function getLoggingSettings(context, naam) {
    const settings = context.logging?.[naam];
    should.exist(settings, `geen 'logging.${naam}' instellingen gevonden. Voeg deze toe aan het Cucumber profiel in cucumber.js`);
    return settings;
}

Given('de downstream api is niet beschikbaar', function () {
    stopContainer(getLoggingSettings(this.context, 'downstream').container);
    this.context.downstreamGestopt = true;
});

// De Als-stap zet vóór het request testgegevens in de database (o.a. een standaardautorisatie) en ruimt die na
// het scenario weer op. Daarom wordt de database pas vlak vóór het request gestopt en direct daarna weer gestart.
Given('de database is niet beschikbaar', function () {
    getLoggingSettings(this.context, 'database');
    this.context.databaseNietBeschikbaar = true;
});

// De healthcheck draait in de container; de poort op localhost kan daarna nog even onbereikbaar zijn.
async function wachtTotDatabaseBereikbaarIs() {
    for (let poging = 0; poging < 50; poging++) {
        try {
            await globalThis.pool.query('SELECT 1');
            return;
        }
        catch {
            await sleep(200);
        }
    }
    throw new Error('de database is na tien seconden nog niet bereikbaar');
}

async function metNietBeschikbareDatabaseIndienGevraagd(context, verstuurRequest) {
    if (!context.databaseNietBeschikbaar) {
        return verstuurRequest();
    }

    const database = getLoggingSettings(context, 'database');
    stopContainer(database.container);
    try {
        return await verstuurRequest();
    }
    finally {
        await startContainerEnWachtOpHealthy(database.container);
        await wachtTotDatabaseBereikbaarIs();
    }
}

// Start de downstream api weer, ook als het scenario is mislukt, zodat volgende scenario's niet falen.
After({ tags: '@logging' }, async function () {
    if (!this.context.downstreamGestopt) {
        return;
    }

    const downstream = getLoggingSettings(this.context, 'downstream');
    await startContainer(downstream.container, downstream.url);
    this.context.downstreamGestopt = false;
});

module.exports = {
    metNietBeschikbareDatabaseIndienGevraagd
};

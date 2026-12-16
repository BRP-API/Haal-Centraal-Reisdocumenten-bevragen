const { Then } = require('@cucumber/cucumber');
const should = require('chai').should();
const { waitForLogLinesPerTraceId } = require('./containerLogHelpers');

Then('zijn er {int} logregels met trace.id {string} gelogd', async function (aantal, traceId) {
    should.exist(this.context.logContainerName, 'geen logContainerName geconfigureerd');

    const counts = await waitForLogLinesPerTraceId(this.context.logContainerName, this.context.scenarioStart, [traceId], aantal);

    counts.get(traceId).should.equal(aantal, `aantal logregels met trace.id '${traceId}' in container log van '${this.context.logContainerName}'`);
});

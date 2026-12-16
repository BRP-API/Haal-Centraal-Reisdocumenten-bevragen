const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

/**
 * Leest de logregels van een docker container vanaf het opgegeven tijdstip.
 * Regels die geen JSON zijn worden genegeerd.
 */
async function readContainerLogLines(containerName, since) {
    const { stdout, stderr } = await execFileAsync(
        'docker',
        ['logs', '--since', since, containerName],
        { maxBuffer: 64 * 1024 * 1024 }
    );

    return `${stdout}\n${stderr}`
        .split('\n')
        .map(parseJson)
        .filter((line) => line !== undefined);
}

function parseJson(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
        return undefined;
    }
    try {
        return JSON.parse(trimmed);
    }
    catch {
        return undefined;
    }
}

/**
 * ECS logregels kunnen trace.id als dotted key of als genest object bevatten.
 */
function getTraceId(logLine) {
    return logLine['trace.id'] ?? logLine.trace?.id;
}

function countLogLinesPerTraceId(logLines, traceIds) {
    const counts = new Map(traceIds.map((id) => [id, 0]));
    for (const logLine of logLines) {
        const traceId = getTraceId(logLine);
        if (counts.has(traceId)) {
            counts.set(traceId, counts.get(traceId) + 1);
        }
    }
    return counts;
}

const LOG_POLL_INTERVAL_MS = 50;
const LOG_POLL_MAX_ATTEMPTS = 20;

/**
 * Leest de container log totdat er voor elke trace.id minimaal het verwachte aantal logregels is,
 * of het maximaal aantal pogingen is bereikt. De console logger schrijft asynchroon, daarom wordt er gepolld.
 * Geeft per trace.id het aantal gevonden logregels terug.
 */
async function waitForLogLinesPerTraceId(containerName, since, traceIds, expectedCount) {
    let counts;
    for (let attempt = 1; attempt <= LOG_POLL_MAX_ATTEMPTS; attempt++) {
        const logLines = await readContainerLogLines(containerName, since);
        counts = countLogLinesPerTraceId(logLines, traceIds);
        if ([...counts.values()].every((count) => count >= expectedCount)) {
            break;
        }
        await sleep(LOG_POLL_INTERVAL_MS); //NOSONAR 9382: omdat het loggen asynchroon is, moeten we even wachten voordat we opnieuw lezen
    }
    return counts;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
    readContainerLogLines,
    countLogLinesPerTraceId,
    waitForLogLinesPerTraceId
};

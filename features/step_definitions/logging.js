const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');

// Docker wordt met een absoluut pad gestart en niet via PATH opgezocht. Anders kan iemand die in een map uit PATH
// mag schrijven een eigen 'docker' neerzetten die wordt uitgevoerd (Sonar S4036). Alleen mappen die van root zijn:
// /usr/bin (Linux, o.a. GitHub Actions) en /usr/local/bin (macOS, symlink van Docker Desktop).
const DOCKER_KANDIDATEN = ['/usr/bin/docker', '/usr/local/bin/docker'];

let dockerPad;

function geefDockerPad() {
    dockerPad ??= DOCKER_KANDIDATEN.find(pad => existsSync(pad));
    if (!dockerPad) {
        throw new Error(`docker niet gevonden op ${DOCKER_KANDIDATEN.join(' of ')}`);
    }
    return dockerPad;
}

// execFileSync met een argumentenlijst start geen shell, dus een containernaam kan niet als commando worden uitgevoerd.
function docker(argumenten, opties) {
    return execFileSync(geefDockerPad(), argumenten, opties);
}

// De logging-scenario's bekijken de logregels alleen via de console-uitvoer en de configuratie van de container
// (docker logs, docker inspect, docker diff), zodat ze ook bruikbaar zijn voor API's die niet in .NET zijn gebouwd.

// Leest de logregels van de container zoals ze op de console (stdout) zijn geschreven.
function leesConsoleregels(container) {
    const uitvoer = docker(['logs', container], {
        encoding: 'utf8',
        maxBuffer: 512 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore']
    });
    return splitsInRegels(uitvoer);
}

function splitsInRegels(tekst) {
    return tekst.split('\n').filter(regel => regel.trim() !== '');
}

// Regels die geen JSON zijn (bijv. van de bootstrap-logger) worden overgeslagen.
function naarLogregels(regels) {
    const logregels = [];
    for (const regel of regels) {
        try {
            const logregel = JSON.parse(regel);
            if (logregel !== null && typeof logregel === 'object') {
                logregels.push(logregel);
            }
        }
        catch {
            // geen JSON
        }
    }
    return logregels;
}

// Zoekt de waarde van 'log_type', ongeacht waar de ECS-formatter de property heeft neergezet (bijv. onder 'labels').
function zoekLogType(waarde) {
    if (waarde === null || typeof waarde !== 'object') {
        return undefined;
    }
    if (typeof waarde.log_type === 'string') {
        return waarde.log_type;
    }
    for (const sleutel of Object.keys(waarde)) {
        const gevonden = zoekLogType(waarde[sleutel]);
        if (gevonden !== undefined) {
            return gevonden;
        }
    }
    return undefined;
}

function filterOpLogType(logregels, logType) {
    return logregels.filter(logregel => zoekLogType(logregel) === logType);
}

// Een ECS-veldpad zoals 'http.request.body.content' kan in de JSON genest zijn ('http' > 'request' > ...)
// of (deels) als één sleutel met punten voorkomen ('http' > 'request.body.content'). Beide worden ondersteund.
function zoekVeld(object, pad) {
    if (object === null || typeof object !== 'object') {
        return undefined;
    }
    const delen = pad.split('.');
    for (let i = delen.length; i > 0; i--) {
        const sleutel = delen.slice(0, i).join('.');
        if (!Object.hasOwn(object, sleutel)) {
            continue;
        }
        if (i === delen.length) {
            return { ouder: object, sleutel };
        }
        const gevonden = zoekVeld(object[sleutel], delen.slice(i).join('.'));
        if (gevonden !== undefined) {
            return gevonden;
        }
    }
    return undefined;
}

function heeftVeld(object, pad) {
    return zoekVeld(object, pad) !== undefined;
}

function geefVeld(object, pad) {
    const gevonden = zoekVeld(object, pad);
    return gevonden === undefined ? undefined : gevonden.ouder[gevonden.sleutel];
}

// Legt vast hoeveel regels er op de console staan, zodat na de aanroep alleen de nieuwe regels worden bekeken.
function legBeginstandVast(logging) {
    return {
        console: leesConsoleregels(logging.container).length
    };
}

function leesNieuweLogregels(logging, beginstand) {
    const consoleRuw = leesConsoleregels(logging.container).slice(beginstand.console);
    return {
        consoleRuw,
        console: naarLogregels(consoleRuw)
    };
}

// Per request wordt minimaal één 'insecure' en één 'secure' logregel verwacht.
function isCompleet(nieuw) {
    return filterOpLogType(nieuw.console, 'insecure').length > 0 &&
        filterOpLogType(nieuw.console, 'secure').length > 0;
}

// Logregels worden kort na de response geschreven, en docker logs kan iets achterlopen.
// Daarom wordt maximaal twee seconden gewacht tot de console de verwachte regels heeft.
// Daarna wordt nog even gewacht, zodat ook regels die later komen worden meegeteld
// (nodig voor stappen die controleren dat er niet méér regels zijn geschreven).
async function wachtOpNieuweLogregels(logging, beginstand) {
    let nieuw = leesNieuweLogregels(logging, beginstand);
    for (let poging = 0; poging < 20 && !isCompleet(nieuw); poging++) {
        await sleep(100);
        nieuw = leesNieuweLogregels(logging, beginstand);
    }
    await sleep(300);
    return leesNieuweLogregels(logging, beginstand);
}

// Een ECS-logregel is een JSON-object met in elk geval een tijdstip, een logniveau en een ECS-versie.
function isEcsLogregel(regel) {
    const logregel = naarLogregels([regel])[0];
    return logregel !== undefined &&
        logregel['@timestamp'] !== undefined &&
        (logregel['log.level'] !== undefined || logregel.log?.level !== undefined) &&
        (logregel['ecs.version'] !== undefined || logregel.ecs?.version !== undefined);
}

function leesAlleConsoleregels(container) {
    return leesConsoleregels(container);
}

// Bestanden die in de container zijn toegevoegd of gewijzigd en op een logbestand lijken.
// docker diff toont geen bestanden in volumes; die worden apart gecontroleerd via de mounts.
function zoekLogbestandenInContainer(container) {
    const uitvoer = docker(['diff', container], { encoding: 'utf8' });
    return splitsInRegels(uitvoer)
        .map(regel => regel.slice(2))
        .filter(pad => /\.(log|json)$/i.test(pad) || pad.startsWith('/var/log/'));
}

function zoekLogVolumesInContainer(container) {
    const uitvoer = docker(['inspect', container, '--format', '{{json .Mounts}}'], { encoding: 'utf8' });
    return JSON.parse(uitvoer)
        .map(mount => mount.Destination)
        .filter(bestemming => /log/i.test(bestemming));
}

function stopContainer(container) {
    docker(['stop', container], { stdio: 'ignore' });
}

// Start de container en wacht tot de url antwoordt (ongeacht de statuscode), maximaal tien seconden.
async function startContainer(container, url) {
    docker(['start', container], { stdio: 'ignore' });
    for (let poging = 0; poging < 100; poging++) {
        try {
            await fetch(url);
            return;
        }
        catch {
            await sleep(100);
        }
    }
    throw new Error(`container '${container}' is na tien seconden nog niet bereikbaar op ${url}`);
}

// Start de container en wacht tot de healthcheck van de container 'healthy' meldt, maximaal zestig seconden.
async function startContainerEnWachtOpHealthy(container) {
    docker(['start', container], { stdio: 'ignore' });
    for (let poging = 0; poging < 120; poging++) {
        const status = docker(['inspect', container, '--format', '{{.State.Health.Status}}'], { encoding: 'utf8' }).trim();
        if (status === 'healthy') {
            return;
        }
        await sleep(500);
    }
    throw new Error(`container '${container}' is na zestig seconden nog niet healthy`);
}

module.exports = {
    filterOpLogType,
    geefVeld,
    heeftVeld,
    isEcsLogregel,
    leesAlleConsoleregels,
    legBeginstandVast,
    startContainer,
    startContainerEnWachtOpHealthy,
    stopContainer,
    wachtOpNieuweLogregels,
    zoekLogbestandenInContainer,
    zoekLogVolumesInContainer
};

const { createGegevensgroepAutorisatie } = require('./autorisatie');
const { toDateOrString } = require('./brpDatum');
const { randomUUID } = require('node:crypto');
const should = require('chai').should();
const http = require('node:http');
const https = require('node:https');

function createHeaders(dataTable, extraHeaders) {
    let headers = {};

    if(dataTable !== undefined){
        const filteredParams = dataTable.hashes()
        .filter(function(param) {
            return param.naam.startsWith("header:");
        });
        for (const param of filteredParams) {
            headers[param.naam.slice(8)] = param.waarde;
        }
    }

    if(headers.Accept === undefined) {
        headers.Accept = "application/json";
    }
    if(headers["Content-Type"] === undefined) {
        headers["Content-Type"] = "application/json";
    }
    for (const header of extraHeaders) {
        headers[header.naam] = header.waarde;
    }

    return headers;
}

function isRaadpleegMetBurgerservicenummerAanroep(type, param) {
    return type === 'RaadpleegMetBurgerservicenummer' &&
           param.naam === 'burgerservicenummer';
}

function isRaadpleegMetReisdocumentnummerAanroep(type, param) {
    return type === 'RaadpleegMetReisdocumentnummer' &&
           param.naam === 'reisdocumentnummer';
}

function isArrayParameter(type, param, baseUrl = undefined) {
    return isRaadpleegMetBurgerservicenummerAanroep(type, param) ||
           isRaadpleegMetReisdocumentnummerAanroep(type, param) ||
           param.naam === 'fields' ||
           (baseUrl !== undefined && baseUrl.toLowerCase().includes('gezag'));
}

function mapToRequestBody(filteredParams, type, baseUrl) {
    let requestBody = {};

    for (const param of filteredParams) {
        if (param.naam === '' && param.waarde === '') {
            // do nothing
        }
        else if (isArrayParameter(type, param, baseUrl)) {
                requestBody[param.naam] = param.waarde === '' 
                    ? []
                    : param.waarde.split(',');
        }
        else if (param.naam === 'burgerservicenummer (als string)') {
            requestBody['burgerservicenummer'] = param.waarde;
        }
        else if (param.naam === 'fields (als string)') {
            requestBody['fields'] = param.waarde;
        }
        else if (param.waarde === '(131 maal aNummer)') {
            requestBody[param.naam] = [];
            for(let count=0; count<=131; count++) {
                requestBody[param.naam].push('aNummer');
            }
        }
        else {
            requestBody[param.naam] = toDateOrString(param.waarde, true);
        }
    }
    return requestBody;
}

function createRequestBody(dataTable, baseUrl = undefined) {
    if(dataTable === undefined) {
        return undefined;
    }
    
    const type = dataTable.hashes().find(param => param.naam === 'type')?.waarde;

    const filteredParams = dataTable.hashes()
            .filter(function(param) {
                return !param.naam.startsWith("header:");
            });

    return mapToRequestBody(filteredParams, type, baseUrl);
}

async function getOAuthAccessToken(accessTokenUrl, oAuthSettings) {
    try {
        const response = await fetch(accessTokenUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'client_credentials',
                client_id: oAuthSettings.clientId,
                client_secret: oAuthSettings.clientSecret,
                scope: oAuthSettings.scopes,
                resourceServer: oAuthSettings.resourceServer
            })
        });
        if(!response.ok) {
            throw new Error(`${accessTokenUrl} returns ${response.status}: ${await response.text()}`);
        }
        const data = await response.json();
        return data.access_token;
    }
    catch(e) {
        globalThis.logger.error(e);
    }
}

async function createBearerAuthorizationHeader(afnemerId, gemeenteCode, oAuthSettings) {
    globalThis.logger.info(`createBearerAuthorizationHeader. afnemer: ${afnemerId}, gemeente: ${gemeenteCode}`);

    const oAuthClientSettings = oAuthSettings.clients.find(client => client.afnemerID === afnemerId && client.gemeenteCode === gemeenteCode);
    if(oAuthClientSettings === undefined) {
        globalThis.logger.warn(`geen oAuthSettings gevonden voor afnemerId '${afnemerId}' en gemeenteCode: '${gemeenteCode}'`);
        return undefined;
    }

    const key = gemeenteCode === undefined
        ? afnemerId
        : `${afnemerId}-${gemeenteCode}`;

    if(globalThis.accessToken === undefined) {
        globalThis.accessToken = {};
    }
    if(globalThis.accessToken[key] === undefined) {
        globalThis.logger.debug('geen access token. Authenticate');
        globalThis.accessToken[key] = await getOAuthAccessToken(oAuthSettings.accessTokenUrl, oAuthClientSettings);
    }

    return [
        {
            naam: 'Authorization',
            waarde: 'Bearer ' + globalThis.accessToken[key]
        }
    ];
}

function createBasicAuthorizationHeader(afnemerId, gemeenteCode) {
    return [
        {
            naam: 'Authorization',
            waarde: 'Basic ' + Buffer.from(`${afnemerId}|${gemeenteCode}:tempsolution!`).toString('base64')
        }
    ]
}

async function createAuthorizationHeader(context, afnemerId, gemeenteCode) {
    return context.oAuth.enable
        ? await createBearerAuthorizationHeader(afnemerId, gemeenteCode, context.oAuth)
        : createBasicAuthorizationHeader(afnemerId, gemeenteCode);
}

function addDefaultAutorisatieSettings(context, afnemerID) {
    let sqlData = context.sqlData;
    if(sqlData === undefined) {
        sqlData = [{}];
    }
    
    const heeftAutorisatieSettings = sqlData.some(s => s['autorisatie'] !== undefined);
    if(!heeftAutorisatieSettings){
        let data = sqlData.at(-1);
        data['autorisatie'] = createGegevensgroepAutorisatie(context, afnemerID, undefined);
    }
}

function trimSlashesEnd(value) {
    let end = value.length;
    while (end > 0 && value[end - 1] === '/') {
        end--;
    }
    return value.slice(0, end);
}

function trimSlashesStart(value) {
    let start = 0;
    while (start < value.length && value[start] === '/') {
        start++;
    }
    return value.slice(start);
}

function combineUrl(baseUrl, url) {
    return url
        ? `${trimSlashesEnd(baseUrl)}/${trimSlashesStart(url)}`
        : baseUrl;
}

// Parse de response body als JSON. Valt terug op de ruwe tekst als de body geen geldige JSON is
// (bijv. een lege body of een HTML-foutpagina).
function parseBody(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return text;
    }
}

async function sendWithFetch(config) {
    const response = await fetch(config.url, {
        method: config.method,
        headers: config.headers,
        body: config.body
    });

    return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        data: parseBody(await response.text())
    };
}

// fetch volgt de Fetch-standaard en weigert de methodes CONNECT, TRACE en TRACK
// ("TypeError: 'TRACE' HTTP method is unsupported"). Om te testen dat de API deze methodes
// afwijst, worden ze via node:http(s) verstuurd.
const FETCH_FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

function sendWithNodeHttp(config) {
    const url = new URL(config.url);
    const client = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
        const request = client.request(url, { method: config.method, headers: config.headers }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode,
                headers: response.headers,
                data: parseBody(Buffer.concat(chunks).toString('utf8'))
            }));
            response.on('error', reject);
        });
        request.on('error', reject);
        request.end(config.body);
    });
}

// fetch gooit (anders dan axios) geen exception bij een 4xx/5xx status, alleen bij netwerkfouten.
// De response wordt gemapt naar { status, headers, data } zodat de step definitions ongewijzigd blijven.
async function sendRequest(config) {
    const requestConfig = {
        ...config,
        body: config.data === undefined ? undefined : JSON.stringify(config.data)
    };

    try {
        return FETCH_FORBIDDEN_METHODS.has(config.method)
            ? await sendWithNodeHttp(requestConfig)
            : await sendWithFetch(requestConfig);
    }
    catch(e) {
        // fetch zet de foutcode in e.cause.code, node:http in e.code
        const code = e.cause?.code ?? e.code;
        should.not.equal(code, 'ECONNREFUSED', `${config.url} returns ${code}`);
        should.not.equal(code, 'ECONNRESET', `${config.url} returns ${code}`);
        throw e;
    }
}

/**
 * Zorgt dat elke request een Request-ID header heeft. De API logt deze waarde als trace.id,
 * waarmee na afloop van het scenario de bijbehorende logregels in de container log worden gevonden.
 */
function addRequestId(context, headers) {
    const headerName = Object.keys(headers).find((name) => name.toLowerCase() === 'request-id');
    let requestId = headerName === undefined ? undefined : headers[headerName];
    if(!requestId) {
        requestId = randomUUID();
        headers[headerName ?? 'Request-ID'] = requestId;
    }

    if(context.requestIds === undefined) {
        context.requestIds = [];
    }
    context.requestIds.push(requestId);
}

async function sendBevragenRequest(context, baseUrl, url, extraHeaders, dataTable, httpMethod) {
    const config = {
        method: httpMethod.toUpperCase(),
        url: combineUrl(baseUrl, url),
        data: createRequestBody(dataTable, baseUrl),
        headers: createHeaders(dataTable, extraHeaders)
    };

    

    if(context.isStapDocumentatieScenario) {
      globalThis.logger.info('request', config);  
      return;
    }
    addRequestId(context, config.headers);
    globalThis.logger.info('request', config);

    return await sendRequest(config);
}

async function handleRequest(context, endpoint, dataTable, httpMethod='post') {
    const afnemerId = context.afnemerID;
    const gemeenteCode = context.gemeenteCode;
    const url = context.baseUrl;

    const extraHeaders = context.isStapDocumentatieScenario
        ? [
            {
                naam: 'stap-documentatie-scenario',
                waarde: 'true'
            }
        ]
        : await createAuthorizationHeader(context, afnemerId, gemeenteCode);

    if(extraHeaders === undefined) {
        return;
    }
    if(context.addAcceptGezagVersionHeader) {
        extraHeaders.push({
            naam: 'accept-gezag-version',
            waarde: '2'
        });
    }
    context.response = await sendBevragenRequest(context, url, endpoint, extraHeaders, dataTable, httpMethod);
}

module.exports = {
    addDefaultAutorisatieSettings,
    handleRequest
}

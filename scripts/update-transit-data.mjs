import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GRAPHQL_URL = 'https://ebus.tycg.gov.tw/ebus/graphql';
const SMALL_BUS_TYPE = 10;
const ROUTE_DETAIL_BATCH_SIZE = 20;
const SCHEDULE_BATCH_SIZE = 10;
const SCHEDULE_DAYS = 7;
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_PATH = resolve(PROJECT_ROOT, 'official-transit-data.json');

function taipeiDateParts(date = new Date()) {
  const values = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  return Object.fromEntries(values.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
}

function scheduleDateRange() {
  const { year, month, day } = taipeiDateParts();
  const firstDay = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));

  return Array.from({ length: SCHEDULE_DAYS }, (_, offset) => {
    const date = new Date(firstDay);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  });
}

function makeRouteDetailQuery(batch) {
  const selections = batch.map((route, index) =>
    'r' + index + ':route(xno:' + Number(route.id) + ',lang:"zh"){id name departure destination opType description routeGroup routePoint{go back} stations{edges{orderNo goBack node{id name lat lon}}}}'
  );

  return 'query {' + selections.join(' ') + '}';
}

function makeScheduleQuery(batch, date) {
  const selections = batch.map((route, index) =>
    's' + index + ':dailySchedule(xno:' + Number(route.id) + ',date:"' + date + '"){' +
      '__typename ' +
      '... on DailyTimeTableConnection{edges{node{goBack scheduleTime}}} ' +
      '... on DailyHeadwayConnection{edges{node{goBack peakType startTime endTime upperLimit lowerLimit}}}' +
    '}'
  );

  return 'query {' + selections.join(' ') + '}';
}

async function graphql(query) {
  let lastError;

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(GRAPHQL_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(30_000)
      });

      if (!response.ok) throw new Error('Official API returned HTTP ' + response.status);
      const payload = await response.json();
      if (payload.errors?.length) {
        throw new Error(payload.errors.map(error => error.message).join('; '));
      }
      return payload.data;
    }
    catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise(resolveDelay => setTimeout(resolveDelay, 750 * (2 ** attempt)));
      }
    }
  }

  throw lastError;
}

async function fetchRouteCatalog() {
  const catalog = await graphql('query { routes(lang:"zh") { edges { node { id seq name opType } } } }');
  return (catalog.routes?.edges || [])
    .map(edge => edge.node)
    .filter(route => Number(route.opType) === SMALL_BUS_TYPE && /^\d+$/.test(String(route.id)))
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

async function fetchRouteDetails(candidates) {
  const routeDetails = new Map();

  for (let start = 0; start < candidates.length; start += ROUTE_DETAIL_BATCH_SIZE) {
    const batch = candidates.slice(start, start + ROUTE_DETAIL_BATCH_SIZE);
    const result = await graphql(makeRouteDetailQuery(batch));

    batch.forEach((route, index) => {
      const detail = result['r' + index];
      if (detail) routeDetails.set(String(route.id), detail);
    });
  }

  return routeDetails;
}

async function fetchSchedules(candidates, dates) {
  const schedulesByRoute = Object.fromEntries(candidates.map(route => [String(route.id), {}]));

  for (const date of dates) {
    for (let start = 0; start < candidates.length; start += SCHEDULE_BATCH_SIZE) {
      const batch = candidates.slice(start, start + SCHEDULE_BATCH_SIZE);
      const result = await graphql(makeScheduleQuery(batch, date));

      batch.forEach((route, index) => {
        // Keep empty or null results too, so the page knows this date was checked by the daily job.
        schedulesByRoute[String(route.id)][date] = result['s' + index] ?? null;
      });
    }
  }

  return schedulesByRoute;
}

function makeRideTimeQuery(batch) {
  const selections = batch.map((route, index) =>
    'e' + index + ':route(xno:' + Number(route.id) + ',lang:"zh"){estimateTimes(first:200){edges{node{id goBack comeTime}}}}'
  );

  return 'query {' + selections.join(' ') + '}';
}

function stopValues(route, goBack, field) {
  return (route?.stations?.edges || [])
    .filter(edge => edge.goBack === goBack)
    .sort((a, b) => a.orderNo - b.orderNo)
    .map(edge => String(edge.node[field]).trim());
}

// Minutes from the first stop to each stop. Null unless every stop shows a clock time and the times never go back,
// which means that they all belong to the same bus, one that has not set off yet.
function rideMinutes(comeTimes) {
  const minutes = [];
  let previous;

  for (const comeTime of comeTimes) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(comeTime || '');
    if (!match) return null;
    let value = Number(match[1]) * 60 + Number(match[2]);
    if (previous !== undefined && value < previous - 720) value += 1440; // a trip that runs past midnight
    if (previous !== undefined && value < previous) return null;
    minutes.push(value);
    previous = value;
  }

  return minutes.map(value => value - minutes[0]);
}

async function readPreviousSnapshot() {
  try {
    return JSON.parse(await readFile(OUTPUT_PATH, 'utf8'));
  }
  catch {
    return {};
  }
}

// Official ride time to every stop, as { '<route id>-<goBack>': [minutes after the trip starts, one per stop] }.
// The official system only shows this for a trip that has not set off, so other routes keep their last known value.
async function fetchRides(routes, schedulesByRoute, previous) {
  const rides = {};
  const previousRoutes = new Map((previous.routes || []).map(route => [String(route.id), route]));
  let fresh = 0;

  for (const route of routes) {
    for (const goBack of [1, 2]) {
      const key = route.id + '-' + goBack;
      // Compared by name, because the official system often swaps a stop's number for that of another pole at the same stop.
      const sameStops = stopValues(route, goBack, 'name').join() === stopValues(previousRoutes.get(String(route.id)), goBack, 'name').join();
      if (previous.rides?.[key] && sameStops) rides[key] = previous.rides[key];
    }
  }

  for (let start = 0; start < routes.length; start += ROUTE_DETAIL_BATCH_SIZE) {
    const batch = routes.slice(start, start + ROUTE_DETAIL_BATCH_SIZE);
    let result;
    try {
      result = await graphql(makeRideTimeQuery(batch));
    }
    catch (error) {
      console.warn('Ride times were not refreshed for ' + batch.length + ' routes:', error.message);
      continue;
    }

    batch.forEach((route, index) => {
      const entries = (result['e' + index]?.estimateTimes?.edges || []).map(edge => edge.node);
      const comeTimes = goBack => {
        const way = entries.filter(entry => entry.goBack === goBack);
        const matches = way.length > 1 && way.map(entry => String(entry.id)).join() === stopValues(route, goBack, 'id').join();
        return matches ? way.map(entry => entry.comeTime) : null;
      };
      const save = (goBack, minutes) => {
        rides[route.id + '-' + goBack] = minutes;
        fresh++;
      };

      const out = comeTimes(1);
      const back = comeTimes(2);
      const outMinutes = out && rideMinutes(out);
      if (outMinutes) save(1, outMinutes);
      if (!back) return;

      const backIsTimed = Object.values(schedulesByRoute[String(route.id)] || {})
        .some(day => day?.edges?.some(edge => edge.node.goBack === 2));
      if (backIsTimed || !out) {
        const backMinutes = rideMinutes(back);
        if (backMinutes) save(2, backMinutes);
      }
      else {
        // No timetable for the way back: the same bus carries straight on, so count from the start of the way out.
        const wholeTrip = rideMinutes([...out, ...back]);
        if (wholeTrip) save(2, wholeTrip.slice(out.length));
      }
    });
  }

  console.log('Ride times: ' + fresh + ' route directions refreshed, ' + Object.keys(rides).length + ' known');
  return rides;
}

async function main() {
  const candidates = await fetchRouteCatalog();
  if (!candidates.length) throw new Error('The official API returned no 桃小巴 routes.');

  const dates = scheduleDateRange();
  const [routeDetails, schedulesByRoute] = await Promise.all([
    fetchRouteDetails(candidates),
    fetchSchedules(candidates, dates)
  ]);
  const routes = candidates.map(route => routeDetails.get(String(route.id))).filter(Boolean);
  const rides = await fetchRides(routes, schedulesByRoute, await readPreviousSnapshot());

  const snapshot = {
    source: '桃園市公車動態資訊系統',
    generatedAt: new Date().toISOString(),
    timezone: 'Asia/Taipei',
    scheduleDates: dates,
    routes,
    schedulesByRoute,
    rides
  };

  await writeFile(OUTPUT_PATH, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  console.log('Wrote ' + routes.length + ' routes and schedules for ' + candidates.length + ' routes across ' + dates.length + ' dates to ' + OUTPUT_PATH);
}

main().catch(error => {
  console.error('Failed to refresh official 桃小巴 data:', error);
  process.exitCode = 1;
});

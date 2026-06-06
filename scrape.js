const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// CLI args: node scrape.js [month] [year]
// month: 1-12 (default: current month)
// year: 4-digit (default: current year)
const MONTH_NAMES_RO = ['ianuarie','februarie','martie','aprilie','mai','iunie','iulie','august','septembrie','octombrie','noiembrie','decembrie'];

const now = new Date();
const inputMonth = parseInt(process.argv[2]) || (now.getMonth() + 1);
const inputYear = parseInt(process.argv[3]) || now.getFullYear();

const MONTH = MONTH_NAMES_RO[inputMonth - 1];
const YEAR = String(inputYear);
const MONTH_NUM = String(inputMonth).padStart(2, '0');
const DAYS_IN_MONTH = new Date(inputYear, inputMonth, 0).getDate();
const BASE_URL = `https://www.bilete.ro/calendar/${MONTH}-${YEAR}`;

const CATEGORY_MAP = {
  'TheaterEvent': 'theater',
  'MusicEvent': 'concert',
  'SocialEvent': 'nightlife',
  'DanceEvent': 'art',
  'ScreeningEvent': 'cinema',
  'SportsEvent': 'sport',
  'Festival': 'concert',
};

function classifyCategory(schemaType, name, desc) {
  if (CATEGORY_MAP[schemaType]) return CATEGORY_MAP[schemaType];
  const text = `${name} ${desc}`.toLowerCase();
  if (text.includes('teatr') || text.includes('comedie') || text.includes('spectacol')) return 'theater';
  if (text.includes('concert') || text.includes('muzic') || text.includes('band') || text.includes('festival')) return 'concert';
  if (text.includes('cinema') || text.includes('film')) return 'cinema';
  if (text.includes('copi') || text.includes('kids') || text.includes('poveste')) return 'children';
  if (text.includes('stand-up') || text.includes('comedy') || text.includes('party') || text.includes('club')) return 'nightlife';
  if (text.includes('expozit') || text.includes('art') || text.includes('muzeu') || text.includes('pictur')) return 'art';
  if (text.includes('ciocolat') || text.includes('wine') || text.includes('food') || text.includes('gastronom')) return 'food';
  return 'other';
}

function makeMapUrl(location) {
  let venue = '';
  if (typeof location === 'object' && location !== null) {
    venue = location.name || '';
    if (location.address) {
      const addr = location.address;
      if (addr.streetAddress) venue = addr.streetAddress;
      else if (addr.addressLocality) venue += ', ' + addr.addressLocality;
    }
  } else if (typeof location === 'string') {
    venue = location;
  }
  venue = venue.replace(/\s+/g, ' ').trim();
  if (!venue) venue = 'Bucharest';
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue)}`;
}

function getVenueName(location) {
  if (typeof location === 'object' && location !== null) {
    return location.name || 'Bucharest';
  }
  return location || 'Bucharest';
}

function getVenueCity(location) {
  if (typeof location === 'object' && location !== null && location.address) {
    return location.address.addressLocality || '';
  }
  return '';
}

async function scrapeDay(browser, day) {
  const dayStr = String(day).padStart(2, '0');
  const url = `${BASE_URL}/${dayStr}/`;
  const date = `${YEAR}-${MONTH_NUM}-${dayStr}`;

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36');

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });

    // Extract JSON-LD structured data
    const jsonLD = await page.evaluate(() => {
      const results = [];
      document.querySelectorAll('script').forEach(s => {
        const t = s.innerText.trim();
        if (t.startsWith('{') && t.includes('@context') && t.includes('schema.org')) {
          try { results.push(JSON.parse(t)); } catch(e) {}
        }
        // Also check for arrays of JSON-LD
        if (t.startsWith('[') && t.includes('schema.org')) {
          try {
            const arr = JSON.parse(t);
            if (Array.isArray(arr)) arr.forEach(item => results.push(item));
          } catch(e) {}
        }
      });
      return results;
    });

    const events = jsonLD.map(item => {
      const name = item.name || '';
      // Remove date suffix like "- 12 iun 2026"
      const cleanName = name.replace(/\s*-\s*\d{1,2}\s+(iun|ian|feb|mar|apr|mai|iul|aug|sep|oct|nov|dec)\s*\d{4}\s*$/i, '').trim();
      const desc = item.description || '';
      const startDate = item.startDate || `${date}T20:00:00`;
      const timeMatch = startDate.match(/T(\d{2}:\d{2})/);
      const time = timeMatch ? timeMatch[1] : '20:00';
      const category = classifyCategory(item['@type'] || '', cleanName, desc);
      const venue = getVenueName(item.location);
      const city = getVenueCity(item.location);
      const ticketsUrl = item.url || url;

      return {
        id: 0,
        title: cleanName,
        titleEn: '',
        date,
        time,
        endTime: '',
        venue: venue + (city ? ', ' + city : ''),
        city: city || 'Bucharest',
        price: 'Check tickets',
        category,
        categoryLabel: category,
        description: desc.substring(0, 200),
        ticketsUrl,
        mapUrl: makeMapUrl(item.location),
        image: item.image || '',
      };
    });

    // Also try to get prices from the visible page
    const priceData = await page.evaluate(() => {
      const prices = [];
      document.querySelectorAll('.list-group-item, .event-price, .pret, .price').forEach(el => {
        const t = el.innerText.trim();
        if (t.match(/de la\s+\d/i) || t.match(/\d+\s*(RON|lei|EUR)/i)) {
          prices.push(t);
        }
      });
      // Also parse from body text
      const body = document.body.innerText;
      const priceMatches = body.match(/de la\s+[\d.,]+\s*(RON|lei|EUR)/gi) || [];
      priceMatches.forEach(p => prices.push(p));
      return [...new Set(prices)];
    });

    // Match prices to events
    events.forEach((e, i) => {
      if (priceData[i]) e.price = priceData[i];
    });

    await page.close();
    return events;
  } catch (err) {
    console.error(`  Error on day ${day}: ${err.message}`);
    await page.close();
    return [];
  }
}

async function main() {
  console.log(`\n🗓  Scraping Bucharest events for ${MONTH} ${YEAR}\n`);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const allEvents = [];
  const seen = new Set();

  for (let day = 1; day <= DAYS_IN_MONTH; day++) {
    const dayStr = String(day).padStart(2, '0');
    process.stdout.write(`  ${MONTH} ${dayStr}... `);

    const events = await scrapeDay(browser, day);

    let newCount = 0;
    events.forEach(e => {
      const key = `${e.date}-${e.title.substring(0, 40).toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        allEvents.push(e);
        newCount++;
      }
    });

    console.log(`${events.length} found, ${newCount} new`);
  }

  // Filter to Bucharest + metro area only
  const BUCHAREST_KEYWORDS = ['bucuresti', 'bucharest', 'bucurești', 'popesti-leordeni', 'popești-leordeni', 'mogosoaia', 'mogoșoaia', 'voluntari', 'pantelimon', 'bragadiru', 'chitila', 'otopeni'];
  const bucharestEvents = allEvents.filter(e => {
    const v = (e.venue + ' ' + e.city + ' ' + e.title).toLowerCase();
    return BUCHAREST_KEYWORDS.some(kw => v.includes(kw));
  });

  // Sort by date and time
  bucharestEvents.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.time.localeCompare(b.time);
  });

  // Assign sequential IDs
  bucharestEvents.forEach((e, i) => e.id = i + 1);

  await browser.close();

  const outPath = path.join(__dirname, 'events.json');
  fs.writeFileSync(outPath, JSON.stringify(bucharestEvents, null, 2), 'utf-8');

  console.log(`\n✅ Done! ${bucharestEvents.length} Bucharest events → events.json (${allEvents.length} total scraped, ${allEvents.length - bucharestEvents.length} filtered out)`);

  // Summary
  const byDay = {};
  const byCat = {};
  bucharestEvents.forEach(e => {
    byDay[e.date] = (byDay[e.date] || 0) + 1;
    byCat[e.category] = (byCat[e.category] || 0) + 1;
  });

  console.log('\nEvents per day:');
  Object.entries(byDay).forEach(([d, c]) => console.log(`  ${d}: ${c}`));
  console.log('\nEvents by category:');
  Object.entries(byCat).sort((a,b) => b[1]-a[1]).forEach(([c, n]) => console.log(`  ${c}: ${n}`));
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});

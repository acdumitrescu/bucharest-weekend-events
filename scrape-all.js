const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// --- Config ---
const MONTH_NAMES_RO = ['ianuarie','februarie','martie','aprilie','mai','iunie','iulie','august','septembrie','octombrie','noiembrie','decembrie'];
const now = new Date();
const inputMonth = parseInt(process.argv[2]) || (now.getMonth() + 1);
const inputYear = parseInt(process.argv[3]) || now.getFullYear();
const MONTH_RO = MONTH_NAMES_RO[inputMonth - 1];
const YEAR = String(inputYear);
const MONTH_NUM = String(inputMonth).padStart(2, '0');
const DAYS_IN_MONTH = new Date(inputYear, inputMonth, 0).getDate();

const BUCHAREST_KEYWORDS = ['bucuresti', 'bucharest', 'bucurești', 'popesti-leordeni', 'popești-leordeni', 'mogosoaia', 'mogoșoaia', 'voluntari', 'pantelimon', 'bragadiru', 'chitila', 'otopeni'];

const CINEPLEXX_BUCHAREST_IDS = ['1191', '1193']; // Baneasa, Titan

let nextId = 1;
function makeEvent(opts) {
  return {
    id: nextId++,
    title: opts.title || '',
    titleEn: opts.titleEn || '',
    date: opts.date || '',
    time: opts.time || '20:00',
    endTime: opts.endTime || '',
    venue: opts.venue || 'Bucharest',
    city: opts.city || 'Bucuresti',
    price: opts.price || 'Check tickets',
    category: opts.category || 'other',
    description: (opts.description || '').substring(0, 200),
    ticketsUrl: opts.ticketsUrl || '',
    mapUrl: opts.mapUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent((opts.venue || 'Bucharest') + ' Romania')}`,
    image: opts.image || '',
    source: opts.source || 'unknown',
  };
}

function isBucharest(text) {
  const t = (text || '').toLowerCase();
  return BUCHAREST_KEYWORDS.some(kw => t.includes(kw));
}

function makeMapUrl(venue) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue + ' Romania')}`;
}

// ============================================================
// SOURCE 1: Cineplexx API (JSON — no browser needed)
// ============================================================
async function scrapeCineplexx() {
  console.log('\n🎬 Scraping Cineplexx API...');
  const events = [];

  try {
    // Fetch movies for each day of the month
    const dates = [];
    for (let d = 1; d <= DAYS_IN_MONTH; d++) {
      dates.push(`${YEAR}-${MONTH_NUM}-${String(d).padStart(2, '0')}`);
    }

    // Fetch movie list (API returns all currently showing movies)
    const moviesUrl = `https://app.cineplexx.ro/api/v2/movies?date=${dates[0]}&location=all`;
    const res = await fetch(moviesUrl);
    const movies = await res.json();

    // Fetch cinemas for address info
    const cinemasRes = await fetch('https://app.cineplexx.ro/api/v1/cinemas');
    const cinemas = await cinemasRes.json();
    const cinemaMap = {};
    cinemas.forEach(c => { cinemaMap[c.id] = c; });

    const bucharestMovies = movies.filter(m =>
      m.cinemaIds && m.cinemaIds.some(id => CINEPLEXX_BUCHAREST_IDS.includes(id))
    );

    console.log(`  Found ${bucharestMovies.length} movies at Bucharest Cineplexx cinemas`);

    for (const movie of bucharestMovies) {
      const title = movie.titleCalculated || movie.title || '';
      const titleOriginal = movie.titleOriginalCalculated || '';
      const startDate = movie.startDate || `${YEAR}-${MONTH_NUM}-01`;
      const poster = movie.posterImage || '';
      const genres = (movie.genres || []).join(', ');
      const runtime = movie.runTime ? `${movie.runTime} min` : '';
      const rating = movie.rating || '';
      const desc = movie.descriptionShortCalculated || movie.descriptionCalculated || '';

      // Create one event per day the movie is showing (from startDate to end of month)
      const startDay = parseInt(startDate.split('-')[2]) || 1;
      for (let d = startDay; d <= DAYS_IN_MONTH; d++) {
        const date = `${YEAR}-${MONTH_NUM}-${String(d).padStart(2, '0')}`;

        // Add for each Bucharest cinema
        for (const cinemaId of movie.cinemaIds.filter(id => CINEPLEXX_BUCHAREST_IDS.includes(id))) {
          const cinema = cinemaMap[cinemaId];
          const cinemaName = cinema ? cinema.name : 'Cineplexx Bucharest';
          const cinemaAddr = cinema ? `${cinema.address1}, ${cinema.address2}` : 'Bucharest';

          events.push(makeEvent({
            title: `${title} @ ${cinemaName}`,
            titleEn: titleOriginal !== title ? titleOriginal : '',
            date,
            time: '14:30', // Typical first screening
            venue: `${cinemaName}, ${cinemaAddr}`,
            city: 'Bucuresti',
            price: 'Check Cineplexx app',
            category: 'cinema',
            description: `${genres} | ${runtime} | ${rating} — ${desc}`,
            ticketsUrl: `https://www.cineplexx.ro/film?date=${date}&category=now`,
            mapUrl: cinema ? `https://www.google.com/maps/search/?api=1&query=${cinema.geo.latitude},${cinema.geo.longitude}` : makeMapUrl(cinemaName),
            image: poster,
            source: 'cineplexx',
          }));
        }
      }
    }

    console.log(`  ✅ ${events.length} Cineplexx movie entries`);
  } catch (err) {
    console.error(`  ❌ Cineplexx error: ${err.message}`);
  }

  return events;
}

// ============================================================
// SOURCE 2: Cinema City (scrape homepage movie list)
// ============================================================
async function scrapeCinemaCity(browser) {
  console.log('\n🎬 Scraping Cinema City...');
  const events = [];

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36');

  try {
    await page.goto('https://www.cinemacity.ro/', { waitUntil: 'networkidle2', timeout: 30000 });

    // Wait for movie titles to load (not just placeholders)
    await page.waitForFunction(() => {
      const text = document.body.innerText;
      return text.includes('ACUM ÎN PROGRAM') && !text.includes('Posterele se încarcă');
    }, { timeout: 10000 }).catch(() => {});

    const movies = await page.evaluate(() => {
      const text = document.body.innerText;
      const nowMatch = text.match(/ACUM ÎN PROGRAM\s*([\s\S]*?)CUMPĂRĂ ACUM/);
      const soonMatch = text.match(/ÎN CURÂND\s*([\s\S]*?)FORMATE SPECIALE/);

      const PLACEHOLDERS = [
        'posterele se încarcă', 'te rugăm să aștepți', 'loading', 'please wait',
        'se încarcă', 'încărcare', 'nicio imagine', 'no image', 'placeholder',
        'vezi toate', 'mai multe', 'toate filmele', 'toate evenimentele',
      ];

      const parseMovies = (block) => {
        if (!block) return [];
        return block.split('\n')
          .map(l => l.trim())
          .filter(l => l.length > 2 && !l.match(/^\d+$/) && !l.includes('🎬'))
          .filter(l => !l.includes('dub') && !l.includes('Hu dub') && !l.includes('Ua dub'))
          .filter(l => {
            const lower = l.toLowerCase();
            return !PLACEHOLDERS.some(p => lower.includes(p));
          });
      };

      return {
        nowShowing: parseMovies(nowMatch?.[1]),
        comingSoon: parseMovies(soonMatch?.[1]),
      };
    });

    // Create events for currently showing movies (available all month)
    for (const title of movies.nowShowing) {
      for (let d = 1; d <= DAYS_IN_MONTH; d++) {
        const date = `${YEAR}-${MONTH_NUM}-${String(d).padStart(2, '0')}`;
        events.push(makeEvent({
          title: `${title} @ Cinema City`,
          date,
          time: '15:00',
          venue: 'Cinema City Bucharest',
          city: 'Bucuresti',
          price: 'Check Cinema City app',
          category: 'cinema',
          description: `Now showing at Cinema City Bucharest. Check cinemacity.ro for exact showtimes.`,
          ticketsUrl: 'https://www.cinemacity.ro/',
          mapUrl: makeMapUrl('Cinema City Bucharest'),
          source: 'cinemacity',
        }));
      }
    }

    console.log(`  ${movies.nowShowing.length} now showing, ${movies.comingSoon.length} coming soon`);
    console.log(`  ✅ ${events.length} Cinema City entries`);
  } catch (err) {
    console.error(`  ❌ Cinema City error: ${err.message}`);
  }

  await page.close();
  return events;
}

// ============================================================
// SOURCE 3: iabilet.ro (scrape event listings)
// ============================================================
async function scrapeIabilet(browser) {
  console.log('\n🎵 Scraping iabilet.ro...');
  const events = [];

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36');

  try {
    await page.goto('https://www.iabilet.ro/bilete-bucuresti/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('body', { timeout: 5000 });

    // Scroll to load more events
    for (let i = 0; i < 5; i++) {
      await page.evaluate(() => window.scrollBy(0, 1000));
      await new Promise(r => setTimeout(r, 500));
    }

    const items = await page.evaluate(() => {
      const results = [];
      // iabilet has event cards with date, title, venue, price pattern
      const text = document.body.innerText;
      const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

      let currentDate = '';
      let currentMonth = '';
      let i = 0;

      while (i < lines.length) {
        const line = lines[i];

        // Detect date line like "06\niun" or "06 iun"
        const dateMatch = line.match(/^(\d{1,2})$/);
        if (dateMatch && i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          const monthMap = { 'ian': '01', 'feb': '02', 'mar': '03', 'apr': '04', 'mai': '05', 'iun': '06', 'iul': '07', 'aug': '08', 'sep': '09', 'oct': '10', 'noi': '11', 'dec': '12' };
          const monthNum = monthMap[nextLine.toLowerCase()];
          if (monthNum) {
            currentDate = `${new Date().getFullYear()}-${monthNum}-${dateMatch[1].padStart(2, '0')}`;
            i += 2;
            continue;
          }
        }

        // Detect event title (longer text after a date)
        if (currentDate && line.length > 5 && !line.match(/^(ia Bilet|de la|Atenție|Categorii|mai mult|București)/i)) {
          const title = line;
          // Next line should be venue
          let venue = '';
          let price = 'Check tickets';
          let desc = '';

          if (i + 1 < lines.length) {
            const next = lines[i + 1];
            if (next.includes('·') || next.includes('București')) {
              venue = next.replace('·', ',').trim();
            }
          }

          // Look ahead for price
          for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
            const priceMatch = lines[j].match(/de la\s+([\d.,]+)\s*lei/i);
            if (priceMatch) {
              price = `from ${priceMatch[1]} RON`;
              break;
            }
            const priceMatch2 = lines[j].match(/^(\d+)\s*lei$/i);
            if (priceMatch2) {
              price = `${priceMatch2[1]} RON`;
              break;
            }
          }

          if (venue.toLowerCase().includes('bucurești') || venue.toLowerCase().includes('bucuresti')) {
            results.push({ title, date: currentDate, venue, price });
          }
        }

        i++;
      }

      return results;
    });

    for (const item of items) {
      // Classify category
      const t = item.title.toLowerCase();
      let category = 'other';
      if (t.includes('stand-up') || t.includes('comedy') || t.includes('comedie')) category = 'nightlife';
      else if (t.includes('concert') || t.includes('band') || t.includes('live')) category = 'concert';
      else if (t.includes('teatru') || t.includes('spectacol')) category = 'theater';
      else if (t.includes('party') || t.includes('club') || t.includes('seară')) category = 'nightlife';
      else if (t.includes('atelier') || t.includes('workshop')) category = 'art';
      else if (t.includes('copi') || t.includes('kids')) category = 'children';

      events.push(makeEvent({
        title: item.title,
        date: item.date,
        time: '20:00',
        venue: item.venue || 'Bucharest',
        city: 'Bucuresti',
        price: item.price,
        category,
        description: '',
        ticketsUrl: 'https://www.iabilet.ro/bilete-bucuresti/',
        mapUrl: makeMapUrl(item.venue || 'Bucharest'),
        source: 'iabilet',
      }));
    }

    console.log(`  ✅ ${events.length} iabilet events`);
  } catch (err) {
    console.error(`  ❌ iabilet error: ${err.message}`);
  }

  await page.close();
  return events;
}

// ============================================================
// SOURCE 4: bilete.ro (JSON-LD from calendar pages)
// ============================================================
async function scrapeBileteRo(browser) {
  console.log('\n🎭 Scraping bilete.ro...');
  const events = [];
  const seen = new Set();

  for (let day = 1; day <= DAYS_IN_MONTH; day++) {
    const dayStr = String(day).padStart(2, '0');
    const url = `https://www.bilete.ro/calendar/${MONTH_RO}-${YEAR}/${dayStr}/`;
    const date = `${YEAR}-${MONTH_NUM}-${dayStr}`;

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36');

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });

      const jsonLD = await page.evaluate(() => {
        const results = [];
        document.querySelectorAll('script').forEach(s => {
          const t = s.innerText.trim();
          if (t.startsWith('{') && t.includes('@context') && t.includes('schema.org')) {
            try { results.push(JSON.parse(t)); } catch(e) {}
          }
        });
        return results;
      });

      for (const item of jsonLD) {
        const name = (item.name || '').replace(/\s*-\s*\d{1,2}\s+(iun|ian|feb|mar|apr|mai|iul|aug|sep|oct|nov|dec)\s*\d{4}\s*$/i, '').trim();
        const startDate = item.startDate || `${date}T20:00:00`;
        const timeMatch = startDate.match(/T(\d{2}:\d{2})/);
        const time = timeMatch ? timeMatch[1] : '20:00';

        let venue = 'Bucharest';
        let city = 'Bucuresti';
        if (item.location) {
          if (typeof item.location === 'object') {
            venue = item.location.name || 'Bucharest';
            city = item.location.address?.addressLocality || 'Bucuresti';
          }
        }

        if (!isBucharest(venue + ' ' + city)) continue;

        const key = `${date}-${name.substring(0, 40).toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);

        // Classify
        const schemaType = item['@type'] || '';
        let category = 'other';
        if (schemaType === 'TheaterEvent') category = 'theater';
        else if (schemaType === 'MusicEvent') category = 'concert';
        else if (schemaType === 'ScreeningEvent') category = 'cinema';
        else if (schemaType === 'SportsEvent') category = 'sport';
        else {
          const t = (name + ' ' + (item.description || '')).toLowerCase();
          if (t.includes('teatr') || t.includes('comedie') || t.includes('spectacol')) category = 'theater';
          else if (t.includes('concert') || t.includes('muzic') || t.includes('opera') || t.includes('festival')) category = 'concert';
          else if (t.includes('cinema') || t.includes('film')) category = 'cinema';
          else if (t.includes('copi') || t.includes('poveste')) category = 'children';
          else if (t.includes('stand-up') || t.includes('comedy')) category = 'nightlife';
        }

        events.push(makeEvent({
          title: name,
          date,
          time,
          venue: venue + (city !== 'Bucuresti' ? ', ' + city : ''),
          city,
          price: 'Check tickets',
          category,
          description: (item.description || '').substring(0, 200),
          ticketsUrl: item.url || url,
          mapUrl: makeMapUrl(venue),
          image: item.image || '',
          source: 'bilete',
        }));
      }
    } catch (err) {
      // Silently skip failed days
    }

    await page.close();
    process.stdout.write(`  ${dayStr} `);
  }

  console.log(`\n  ✅ ${events.length} bilete.ro events`);
  return events;
}

// ============================================================
// SOURCE 5: OnEvent.ro (EventON WordPress plugin)
// ============================================================
async function scrapeOnEvent(browser) {
  console.log('\n📅 Scraping OnEvent.ro...');
  const events = [];

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36');

  try {
    await page.goto('https://www.onevent.ro/orase/bucuresti/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('.eventon_list_event', { timeout: 10000 });

    // Scroll to load more events
    for (let i = 0; i < 10; i++) {
      await page.evaluate(() => window.scrollBy(0, 800));
      await new Promise(r => setTimeout(r, 300));
    }

    // Click "Arată mai multe" buttons if present
    for (let i = 0; i < 3; i++) {
      const clicked = await page.evaluate(() => {
        const btn = document.querySelector('.evoMoreBtn, [class*=more_events], .eventon_more_events');
        if (btn) { btn.click(); return true; }
        return false;
      });
      if (!clicked) break;
      await new Promise(r => setTimeout(r, 1500));
    }

    const items = await page.evaluate(() => {
      const events = document.querySelectorAll('.eventon_list_event');
      const results = [];

      const days = ['Lun','Mar','Mie','Joi','Vin','Sâm','Dum','Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
      const monthMap = { 'Ian': '01', 'Feb': '02', 'Mar': '03', 'Apr': '04', 'Mai': '05', 'Iun': '06', 'Iul': '07', 'Aug': '08', 'Sep': '09', 'Oct': '10', 'Noi': '11', 'Dec': '12' };

      events.forEach(el => {
        const text = el.innerText.trim();
        const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length < 5) return;

        let idx = 0;
        const dayAbbr = lines[idx++] || '';
        const dayNum = lines[idx++] || '';
        const monthAbbr = lines[idx++] || '';

        // Check for end date
        if (lines[idx] && days.some(d => lines[idx].includes(d))) {
          idx += 2; // skip end day abbr + num
        }

        const title = lines[idx++] || '';
        const venue = lines[idx++] || '';
        const time = lines[idx++] || '';

        let rating = '', city = '', cats = '';
        for (let j = idx; j < lines.length; j++) {
          if (lines[j].match(/^\(\d+\)$/)) rating = lines[j];
          else if (lines[j].includes('Bucureşti') || lines[j].includes('București')) city = 'Bucuresti';
          else cats += lines[j] + ' ';
        }

        const monthNum = monthMap[monthAbbr] || '06';
        const date = `${new Date().getFullYear()}-${monthNum}-${dayNum.padStart(2, '0')}`;

        // Parse time
        const timeMatch = time.match(/(\d{1,2}:\d{2})/);
        const startTime = timeMatch ? timeMatch[1] : '20:00';
        const endTimeMatch = time.match(/-\s*(\d{1,2}:\d{2})/);
        const endTime = endTimeMatch ? endTimeMatch[1] : '';

        // Classify category
        const catLower = cats.toLowerCase();
        let category = 'other';
        if (catLower.includes('concert') || catLower.includes('muzic') || catLower.includes('festival')) category = 'concert';
        else if (catLower.includes('teatru') || catLower.includes('spectacol')) category = 'theater';
        else if (catLower.includes('cinema') || catLower.includes('film')) category = 'cinema';
        else if (catLower.includes('copii') || catLower.includes('familie')) category = 'children';
        else if (catLower.includes('stand-up') || catLower.includes('comedy') || catLower.includes('petrecere')) category = 'nightlife';
        else if (catLower.includes('art') || catLower.includes('expozi') || catLower.includes('atelier') || catLower.includes('workshop')) category = 'art';
        else if (catLower.includes('mâncare') || catLower.includes('food') || catLower.includes('gastronom') || catLower.includes('băutur')) category = 'food';
        else if (catLower.includes('sport') || catLower.includes('aer liber')) category = 'sport';

        results.push({
          title,
          date,
          time: startTime,
          endTime,
          venue: venue + ', Bucuresti',
          city: 'Bucuresti',
          price: catLower.includes('intrare liberă') || catLower.includes('gratuit') ? 'Free' : 'Check tickets',
          category,
          description: cats.trim(),
          ticketsUrl: 'https://www.onevent.ro/orase/bucuresti/',
          mapUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(venue + ' Bucharest')}`,
          source: 'onevent',
        });
      });

      return results;
    });

    for (const item of items) {
      events.push(makeEvent(item));
    }

    console.log(`  ✅ ${events.length} OnEvent.ro events`);
  } catch (err) {
    console.error(`  ❌ OnEvent.ro error: ${err.message}`);
  }

  await page.close();
  return events;
}

// ============================================================
// MAIN — Run all scrapers and merge
// ============================================================
async function main() {
  console.log(`\n🗓  Multi-source scraper: Bucharest events for ${MONTH_RO} ${YEAR}\n`);
  console.log(`  Sources: iabilet.ro, bilete.ro, OnEvent.ro`);

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  // Run all scrapers (cinema excluded — too many results, pollutes the data)
  const iabiletEvents = await scrapeIabilet(browser);
  const bileteEvents = await scrapeBileteRo(browser);
  const oneventEvents = await scrapeOnEvent(browser);

  await browser.close();

  // Merge all events
  let allEvents = [...iabiletEvents, ...bileteEvents, ...oneventEvents];

  // Remove cinema events (too many, pollutes the data)
  allEvents = allEvents.filter(e => e.category !== 'cinema');

  // Deduplicate by date + title similarity
  const seen = new Set();
  allEvents = allEvents.filter(e => {
    const key = `${e.date}-${e.title.substring(0, 35).toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Sort by date and time
  allEvents.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.time.localeCompare(b.time);
  });

  // Re-assign IDs
  allEvents.forEach((e, i) => e.id = i + 1);

  // Write to events.json
  const outPath = path.join(__dirname, 'events.json');
  fs.writeFileSync(outPath, JSON.stringify(allEvents, null, 2), 'utf-8');

  // Summary
  const bySource = {};
  const byCat = {};
  const byDay = {};
  allEvents.forEach(e => {
    bySource[e.source] = (bySource[e.source] || 0) + 1;
    byCat[e.category] = (byCat[e.category] || 0) + 1;
    byDay[e.date] = (byDay[e.date] || 0) + 1;
  });

  console.log(`\n✅ Total: ${allEvents.length} Bucharest events → events.json\n`);
  console.log('By source:');
  Object.entries(bySource).sort((a,b) => b[1]-a[1]).forEach(([s, n]) => console.log(`  ${s}: ${n}`));
  console.log('\nBy category:');
  Object.entries(byCat).sort((a,b) => b[1]-a[1]).forEach(([c, n]) => console.log(`  ${c}: ${n}`));
  console.log(`\nDays with events: ${Object.keys(byDay).length}`);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});

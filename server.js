const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');

function cleanCoverUrl(url) {
  if (url) {
    return url.split('?')[0];
  }
  return url;
}

function parseDuration(durationStr) {
  if (!durationStr) return undefined;

  let hours = 0;
  let minutes = 0;

  // Use the regex provided by the user, REMOVED 'g' and 'm' flags
  const durationRegex = /^(?:(\d+)\s+[^\d\s]+)?\s*(?:(\d+)\s+[^\d\s]+)$/; 
  // No need to reset lastIndex without the 'g' flag
  const matches = durationStr.match(durationRegex);

  // Check if the regex matched successfully
  // Without 'g', matches will be null if no match, or an array like:
  // [fullMatch, captureGroup1, captureGroup2, ...]
  if (matches) { 
    // matches[1] is the hours capture group (optional)
    // matches[2] is the minutes capture group (mandatory part of the pattern)
    
    if (matches[1]) { // Check if hours group was captured
      hours = parseInt(matches[1], 10);
    }
    // matches[2] should exist if matches is not null, based on the regex structure
    if (matches[2]) { 
      minutes = parseInt(matches[2], 10);
    }
  } else {
      // Log if the regex failed to match
      if (durationStr.trim()) {
        console.warn(`Could not parse duration string using provided regex: "${durationStr}"`);
      }
      // Consider if a fallback or different handling is needed for strings
      // that don't match (e.g., only hours "1 hodina")
      return undefined; // Return undefined if parsing fails
  }

  // Ensure we have valid numbers, default to 0 if parseInt resulted in NaN
  if (isNaN(hours)) hours = 0;
  if (isNaN(minutes)) minutes = 0;

  // Return total duration in minutes
  const durationInMinutes = (hours * 60) + minutes;
  // Keep the log to confirm output
  console.log(`Parsed duration in minutes for "${durationStr}": ${durationInMinutes}`);
  return durationInMinutes;
}

const app = express();
const port = process.env.PORT || 3001;

app.use(cors());

// Middleware to check for AUTHORIZATION header
app.use((req, res, next) => {
  const apiKey = req.headers['authorization'];
  if (!apiKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // part to validate API
  next();
});

const language = process.env.LANGUAGE || 'pl';  // Default to Polish if not specified
const addAudiotekaLinkToDescription = (process.env.ADD_AUDIOTEKA_LINK_TO_DESCRIPTION || 'true').toLowerCase() === 'true';
// Metadata fetch concurrency (configurable via env var). Default to 5 when not provided or invalid.
const DEFAULT_METADATA_CONCURRENCY = 5;
const metadataConcurrency = (() => {
  const v = parseInt(process.env.METADATA_CONCURRENCY, 10);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_METADATA_CONCURRENCY;
})();

class AudiotekaProvider {
  constructor() {
    this.id = 'audioteka';
    this.name = 'Audioteka';
    this.baseUrl = 'https://audioteka.com';
    this.searchUrl = language === 'cz' ? 'https://audioteka.com/cz/vyhledavani/' : 'https://audioteka.com/pl/szukaj/';
  }

  async searchBooks(query, author = '', requestId = 'req') {
    try {
      console.log(`[${requestId}] Searching for: "${query}" by "${author}"`);
      const searchUrl = `${this.searchUrl}?phrase=${encodeURIComponent(query)}`;
      
      const response = await axios.get(searchUrl, {
        headers:
         {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
          'Accept-Language': language === 'cz' ? 'cs-CZ' : 'pl-PL'
        }
      });
      const $ = cheerio.load(response.data);

  console.log(`[${requestId}] Search URL:`, searchUrl);

      const matches = [];
      const seen = new Set();
      // Use prefix class selectors so hashed CSS-module suffixes (e.g. __FDajW)
      // keep working if they change. The old `.adtk-item` class was removed from the site.
      const $books = $('[class*="teaser_teaser__"]');
  console.log(`[${requestId}] Number of books found:`, $books.length);

      $books.each((index, element) => {
        const $book = $(element);
        
        const title = $book.find('[class*="teaser_title__"]').first().text().trim();
        const href = $book.find('a[class*="teaser_link__"]').attr('href');
        const bookUrl = href ? this.baseUrl + href : '';
        const authors = [$book.find('[class*="teaser_author__"]').first().text().trim()];
        // Cover image may be wrapped in <noscript> (lazy loading), which cheerio
        // exposes as raw text — parse it separately if the direct lookup fails.
        let coverSrc = $book.find('img[class*="teaser_coverImage__"]').attr('src');
        if (!coverSrc) {
          const noscriptHtml = $book.find('noscript').html();
          if (noscriptHtml) {
            coverSrc = cheerio.load(noscriptHtml)('img').attr('src');
          }
        }
        const cover = cleanCoverUrl(coverSrc);
        const rating = parseFloat($book.find('[class*="teaser-footer_rating__"]').first().text().trim().replace(',', '.')) || null;

        // data-item-id is no longer present; derive id from the URL slug (ignore trailing slash)
        const id = $book.attr('data-item-id') || bookUrl.split('/').filter(Boolean).pop();

        // Products only (/pl/audiobook/, /cz/audiokniha/), each once: teasers can repeat a product.
        if (!/\/(audiobook|audiokniha)\//.test(bookUrl) || seen.has(bookUrl)) return;
        seen.add(bookUrl);

        if (title && bookUrl && authors.length > 0) {
          matches.push({
            id,
            title,
            authors,
            url: bookUrl,
            cover,
            rating,
            source: {
              id: this.id,
              description: this.name,
              link: this.baseUrl,
            },
          });
        }
      });

      // LOCAL PATCH: Audioteka's search misses some titles that exist (e.g. "Analfabetka, ktera umela pocitat").
      // Fallback: if no result has the queried title, try the slug derived from the title directly.
      try {
        const norm = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const slug = norm(query).replace(/ /g, "-");
        if (slug && !matches.some((m) => norm(m.title) === norm(query))) {
          const slugUrl = `${this.baseUrl}/${language === "cz" ? "cz" : "pl"}/${language === "cz" ? "audiokniha" : "audiobook"}/${slug}/`;
          if (!matches.some((m) => m.url === slugUrl)) {
            const r = await axios.get(slugUrl, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36" }, validateStatus: (st) => st === 200 });
            const $p = cheerio.load(r.data);
            const og = ($p('meta[property="og:title"]').attr("content") || "").replace(/\s*\|\s*Audioteka.*$/, "");
            const idx = og.lastIndexOf(" - ");
            const pTitle = idx > 0 ? og.slice(0, idx).trim() : og.trim();
            const pAuthor = idx > 0 ? og.slice(idx + 3).trim() : "";
            if (pTitle && norm(pTitle) === norm(query)) {
              console.log(`[${requestId}] PATCH slug fallback hit: ${slugUrl}`);
              matches.unshift({ id: slug, title: pTitle, authors: [pAuthor], url: slugUrl, cover: cleanCoverUrl($p('meta[property="og:image"]').attr("content")), rating: null, source: { id: this.id, description: this.name, link: this.baseUrl } });
            }
          }
        }
      } catch (e) {
        console.log(`[${requestId}] PATCH slug fallback miss:`, e.message);
      }

  // Fetch full metadata with limited concurrency to avoid overloading the site
  const fullMetadata = await this.mapWithConcurrency(matches, match => this.getFullMetadata(match, requestId), metadataConcurrency);
      
      // Filter out null results (non-Czech books for Czech users)
      const filteredMetadata = fullMetadata.filter(book => book !== null);
      
  console.log(`[${requestId}] Filtered ${fullMetadata.length - filteredMetadata.length} non-Czech books`);
      
      return { matches: filteredMetadata };
    } catch (error) {
      console.error(`[${requestId}] Error searching books:`, error.message, error.stack);
      return { matches: [] };
    }
  }
  // Helper to map over items with limited concurrency
  async mapWithConcurrency(items, iteratorFn, limit = 5) {
    const results = new Array(items.length);
    let i = 0;
    const workers = Array(Math.min(limit, items.length)).fill().map(async () => {
      while (true) {
        const idx = i++;
        if (idx >= items.length) return;
        try {
          results[idx] = await iteratorFn(items[idx]);
        } catch (err) {
          // keep error isolated per-item
          console.error('Error in mapWithConcurrency item:', err && err.message || err);
          results[idx] = null;
        }
      }
    });
    await Promise.all(workers);
    return results;
  }
  async getFullMetadata(match, requestId = 'req') {
    try {
      console.log(`[${requestId}] Fetching full metadata for: ${match.title}`);
      const response = await axios.get(match.url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
          'Accept-Language': language === 'cz' ? 'cs-CZ' : 'pl-PL'
        }
      });
      const $ = cheerio.load(response.data);
      const labels = detailLabels[language] || detailLabels.pl;

      // The product page renders its details list twice (mobile and desktop layouts), so every
      // label appears twice: take the first matching <dt> only, or every value comes out doubled.
      const cell = (names) => {
        const $dt = $('dt').filter((i, el) => names.includes(cleanText($(el).text()))).first();
        if ($dt.length) return $dt.next('dd');
        // Older layouts: a table or label/value divs.
        const $row = $('table tr').filter((i, el) => names.includes(cleanText($(el).find('td').first().text()))).first();
        if ($row.length) return $row.find('td').last();
        return $('.product-detail-item').filter((i, el) => names.includes(cleanText($(el).find('.label').text()))).first().find('.value');
      };
      const cellText = (names) => cleanText(cell(names).text());
      const cellList = (names) => {
        const $cell = cell(names);
        const links = unique($cell.find('a').map((i, el) => cleanText($(el).text())).get());
        if (links.length) return links;
        const value = cleanText($cell.text());
        return value ? [value] : [];
      };

      // The page also describes the product as JSON-LD (schema.org Product/Audiobook): a fallback.
      const product = productJsonLd($);
      const names = (value) => unique([].concat(value || []).map((n) => cleanText(typeof n === 'string' ? n : n && n.name)));

      let narratorList = cellList(labels.narrator);
      if (!narratorList.length) narratorList = names(product.readBy);
      // A single text value with names run together ("Jan KowalskiAnna Nowak"): split before capitals.
      if (narratorList.length === 1 && !cell(labels.narrator).find('a').length && !narratorList[0].includes(',')) {
        narratorList = narratorList[0].replace(/(\p{Ll})(\p{Lu})/gu, '$1, $2').split(/\s*,\s*/);
      }
      const narrators = unique(narratorList).join(', ');

      const durationInMinutes = parseDuration(cellText(labels.duration)) ?? parseIsoDuration(product.duration);

      const publisher = cellList(labels.publisher).join(', ') || names(product.brand).join(', ');
      const type = cellText(labels.type);

      let genres = cellList(labels.genres);
      if (!genres.length) genres = names(product.genre);

      const authors = cellList(labels.author);
      const productAuthors = names(product.author);

      const bookLanguage = cellText(labels.language) || (typeof product.inLanguage === 'string' ? product.inLanguage : '');
      console.log(`[${requestId}] Book language found: "${bookLanguage}"`);

      // Filter out non-Czech books for Czech users
      if (language === 'cz' && bookLanguage && !/čeština|^cz$|^cs$/i.test(bookLanguage)) {
        console.log(`[${requestId}] Filtering out ${match.title} - language is "${bookLanguage}", not Czech`);
        return null;
      }

      // Collections the product is listed in (editorial lists, not series): kept as tags.
      const tags = unique($('[class*="collections_list__"]').first().find('li a').map((i, el) => cleanText($(el).text())).get());

      const rating = parseFloat(product.aggregateRating && product.aggregateRating.ratingValue) || match.rating || null;

      // CSS-module class names carry a build hash (description_description__6gcfq): match the prefix.
      const descriptionHtml = $('[class*="description_description__"], .product-description, .book-description, .product-desc').first().html();

      // Basic sanitization
      const sanitizedDescription = descriptionHtml
        ? descriptionHtml
            .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
            .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
        : '';

      let description = sanitizedDescription;
      if (addAudiotekaLinkToDescription) {
        const audioTekaLink = `<a href="${match.url}">Audioteka link</a>`;
        description = `${audioTekaLink}<br><br>${sanitizedDescription}`;
      }

      const productImage = [].concat(product.image || []).map((i) => (typeof i === 'string' ? i : i && i.url)).find(Boolean);
      const cover = cleanCoverUrl(
        $('img[class*="product-top_cover__"]').first().attr('src') ||
        productImage ||
        $('meta[property="og:image"]').attr('content') ||
        match.cover
      );

      const languages = language === 'cz'
        ? ['czech']
        : ['polish'];

      const fullMetadata = {
        ...match,
        authors: authors.length ? authors : productAuthors.length ? productAuthors : match.authors,
        cover,
        narrator: narrators,
        duration: durationInMinutes,
        publisher,
        description,
        type,
        genres,
        series: [],
        tags,
        rating,
        languages,
        identifiers: {
          audioteka: match.id,
        },
      };

      console.log(`[${requestId}] Metadata for ${match.title}: narrator "${narrators}", duration ${durationInMinutes}, genres ${JSON.stringify(genres)}`);
      return fullMetadata;
    } catch (error) {
      console.error(`[${requestId}] Error fetching full metadata for ${match.title}:`, error.message, error.stack);
      return match;
    }
  }
}

// Labels of the product page's details list (<dt>Label</dt><dd>value</dd>).
const detailLabels = {
  pl: {
    narrator: ['Głosy', 'Czyta', 'Lektor'],
    duration: ['Długość'],
    publisher: ['Wydawca'],
    type: ['Typ'],
    genres: ['Kategoria'],
    language: ['Język'],
    author: ['Autor'],
  },
  cz: {
    narrator: ['Interpret', 'Čte'],
    duration: ['Délka', 'Stopáž'],
    publisher: ['Vydavatel', 'Nakladatel'],
    type: ['Typ'],
    genres: ['Kategorie', 'Žánr'],
    language: ['Jazyk'],
    author: ['Autor'],
  },
};

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

// The page's schema.org Product/Audiobook node (the first JSON-LD node is Audioteka itself).
function productJsonLd($) {
  let found = {};
  $('script[type="application/ld+json"]').each((i, el) => {
    try {
      const nodes = [].concat(JSON.parse($(el).html() || ''));
      for (const node of nodes) {
        const types = [].concat((node && node['@type']) || []);
        if (types.some((t) => ['Audiobook', 'Product', 'Book'].includes(t))) found = node;
      }
    } catch (e) {
      // Not JSON: skip
    }
  });
  return found;
}

// ISO 8601 duration ("PT6H28M") in minutes.
function parseIsoDuration(value) {
  const m = typeof value === 'string' && value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) return undefined;
  return parseInt(m[1] || '0', 10) * 60 + parseInt(m[2] || '0', 10) + Math.round(parseInt(m[3] || '0', 10) / 60);
}

const provider = new AudiotekaProvider();

app.get('/search', async (req, res) => {
  try {
    console.log('Received search request:', req.query);
    const query = req.query.query;
    const author = req.query.author;

    if (!query) {
      return res.status(400).json({ error: 'Query parameter is required' });
    }

    const results = await provider.searchBooks(query, author);
    
    // Format the response according to the OpenAPI specification
    const formattedResults = {
      matches: results.matches.map(book => ({
        title: book.title,
        subtitle: book.subtitle || undefined,
        author: book.authors.join(', '),
        narrator: book.narrator || undefined,
        publisher: book.publisher || undefined,
        publishedYear: book.publishedDate ? new Date(book.publishedDate).getFullYear().toString() : undefined,
        description: book.description || undefined,
        cover: book.cover || undefined,
        isbn: book.identifiers?.isbn || undefined,
        asin: book.identifiers?.asin || undefined,
        genres: book.genres || undefined,
        tags: book.tags || undefined,
        series: book.series ? book.series.map(seriesName => ({
          series: seriesName,
          sequence: undefined // Audioteka doesn't provide sequence numbers
        })) : undefined,
        language: book.languages && book.languages.length > 0 ? book.languages[0] : undefined,
        duration: book.duration // This will now be the value in minutes from getFullMetadata
      }))
    };

    console.log('Sending response:', JSON.stringify(formattedResults, null, 2));
    res.json(formattedResults);
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.listen(port, () => {
  console.log(`Audioteka provider listening on port ${port}, language: ${language}, add link to description: ${addAudiotekaLinkToDescription}`);
  console.log(`Metadata fetch concurrency: ${metadataConcurrency}`);
});

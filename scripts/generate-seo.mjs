import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const site = 'https://danzo.com.ng';
const apiBase = (process.env.VITE_API_BASE_URL || 'https://api-v2.appdeploy.ai/app/danzo-h68jin').replace(/\\/$/, '');
const products = [];
let nextToken = '';
let pages = 0;

try {
  // Use the already-published public marketplace API. This avoids requiring
  // a new AppDeploy backend deployment just to build SEO landing pages.
  do {
    const url = new URL(apiBase + '/api/products');
    if (nextToken) url.searchParams.set('nextToken', nextToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Marketplace API returned HTTP ' + response.status);
    const payload = await response.json();
    if (!Array.isArray(payload.items)) throw new Error('Marketplace API response did not contain an items array.');
    products.push(...payload.items.filter(p => p && p.id && p.title && !p.isDemo && p.sellerId !== 'danzo-demo-seller'));
    nextToken = typeof payload.nextToken === 'string' ? payload.nextToken : '';
    pages += 1;
    if (pages >= 1000 && nextToken) throw new Error('Product pagination exceeded the safety limit.');
  } while (nextToken);
} catch (error) {
  // Fail the build rather than silently publishing an incomplete sitemap.
  console.error('Could not generate complete product SEO pages from the existing Danzo API:', error.message);
  process.exit(1);
}

const template = await readFile('dist/index.html', 'utf8');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const slugify = value => String(value || '').toLowerCase().normalize('NFKD')
  .replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '').slice(0, 80) || 'listing';
const canonicalFor = p => site + '/product/' + encodeURIComponent(p.id) + '/' + slugify(p.title) + '/';
const money = value => '₦' + Number(value || 0).toLocaleString('en-NG');
const urls = [site + '/'];
const seen = new Set();

for (const p of products) {
  if (seen.has(String(p.id))) continue;
  seen.add(String(p.id));
  const canonical = canonicalFor(p);
  urls.push(canonical);
  const title = String(p.title || 'Product listing') + ' — ' + money(p.price) + ' | Danzo';
  const description = (String(p.description || 'Discover this listing and contact the seller directly on Danzo.') + ' Location: ' + String(p.location || 'Nigeria') + '.').replace(/\\s+/g, ' ').slice(0, 300);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: p.title,
    description,
    sku: String(p.id),
    category: p.category,
    offers: {
      '@type': 'Offer',
      priceCurrency: 'NGN',
      price: Number(p.price || 0),
      availability: 'https://schema.org/InStock',
      url: canonical
    }
  };
  let html = template
    .replace(/<title>[\\s\\S]*?<\\/title>/i, '<title>' + esc(title) + '</title>')
    .replace(/<meta name="description" content="[^"]*"\\s*\\/>/i, '<meta name="description" content="' + esc(description) + '" />')
    .replace(/<link rel="canonical" href="[^"]*"\\s*\\/>/i, '<link rel="canonical" href="' + esc(canonical) + '" />')
    .replace(/<meta property="og:type" content="[^"]*"\\s*\\/>/i, '<meta property="og:type" content="product" />')
    .replace(/<meta property="og:title" content="[^"]*"\\s*\\/>/i, '<meta property="og:title" content="' + esc(title) + '" />')
    .replace(/<meta property="og:description" content="[^"]*"\\s*\\/>/i, '<meta property="og:description" content="' + esc(description) + '" />')
    .replace(/<meta property="og:url" content="[^"]*"\\s*\\/>/i, '<meta property="og:url" content="' + esc(canonical) + '" />')
    .replace(/<meta name="twitter:title" content="[^"]*"\\s*\\/>/i, '<meta name="twitter:title" content="' + esc(title) + '" />')
    .replace(/<meta name="twitter:description" content="[^"]*"\\s*\\/>/i, '<meta name="twitter:description" content="' + esc(description) + '" />')
    .replace(/<script type="application\\/ld\\+json">[\\s\\S]*?<\\/script>/i, '<script type="application/ld+json">' + JSON.stringify(jsonLd).replace(/</g, '\\\\u003c') + '</script>')
    .replace('<div id="root"></div>', '<div id="root"><main><h1>' + esc(p.title) + '</h1><p><strong>' + esc(money(p.price)) + '</strong></p><p>' + esc(description) + '</p><p>Category: ' + esc(p.category) + '</p><p>Condition: ' + esc(p.condition) + '</p><p>Location: ' + esc(p.location) + '</p><p><a href="' + esc(site) + '">Visit Danzo to view this listing and contact the seller</a></p></main></div>');
  html = html.replaceAll('src="./assets/', 'src="/assets/').replaceAll('href="./assets/', 'href="/assets/');
  const relative = path.join('dist', 'product', String(p.id), slugify(p.title), 'index.html');
  await mkdir(path.dirname(relative), { recursive: true });
  await writeFile(relative, html);
}

const xml = '<?xml version="1.0" encoding="UTF-8"?>\\n' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\\n' +
  urls.map(url => '  <url><loc>' + esc(url) + '</loc></url>').join('\\n') +
  '\\n</urlset>\\n';
await writeFile('dist/sitemap.xml', xml);
console.log('Generated ' + seen.size + ' product landing pages and ' + urls.length + ' sitemap URLs from ' + pages + ' public API page(s).');

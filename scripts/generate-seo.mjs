import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const site = 'https://danzo.com.ng';
const apiBase = (process.env.VITE_API_BASE_URL || 'https://api-v2.appdeploy.ai/app/danzo-h68jin').replace(/\/$/, '');
const products = [];
let nextToken = '';
let pages = 0;

try {
  // Use the already-published public marketplace API; no backend deployment needed.
  do {
    const url = new URL(apiBase + '/api/products');
    if (nextToken) url.searchParams.set('nextToken', nextToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Marketplace API returned HTTP ' + response.status);
    const payload = await response.json();
    if (!Array.isArray(payload.items)) throw new Error('Marketplace API response did not contain an items array.');
    products.push(...payload.items.filter(p => p && p.id && p.title && String(p.status || '').toLowerCase() === 'approved' && !p.isDemo && p.sellerId !== 'danzo-demo-seller'));
    nextToken = typeof payload.nextToken === 'string' ? payload.nextToken : '';
    pages += 1;
    if (pages >= 1000 && nextToken) throw new Error('Product pagination exceeded the safety limit.');
  } while (nextToken);
} catch (error) {
  console.error('Could not generate complete product SEO pages from the existing Danzo API:', error.message);
  process.exit(1);
}

const template = await readFile('dist/index.html', 'utf8');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const slugify = value => String(value || '').toLowerCase().normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-')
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
  const description = (String(p.description || 'Discover this listing and contact the seller directly on Danzo.') + ' Location: ' + String(p.location || 'Nigeria') + '.').replace(/\s+/g, ' ').slice(0, 300);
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
    .replace(/<title>[\s\S]*?<\/title>/i, '<title>' + esc(title) + '</title>')
    .replace(/<meta name="description" content="[^"]*"\s*\/>/i, '<meta name="description" content="' + esc(description) + '" />')
    .replace(/<link rel="canonical" href="[^"]*"\s*\/>/i, '<link rel="canonical" href="' + esc(canonical) + '" />')
    .replace(/<meta property="og:type" content="[^"]*"\s*\/>/i, '<meta property="og:type" content="product" />')
    .replace(/<meta property="og:title" content="[^"]*"\s*\/>/i, '<meta property="og:title" content="' + esc(title) + '" />')
    .replace(/<meta property="og:description" content="[^"]*"\s*\/>/i, '<meta property="og:description" content="' + esc(description) + '" />')
    .replace(/<meta property="og:url" content="[^"]*"\s*\/>/i, '<meta property="og:url" content="' + esc(canonical) + '" />')
    .replace(/<meta name="twitter:title" content="[^"]*"\s*\/>/i, '<meta name="twitter:title" content="' + esc(title) + '" />')
    .replace(/<meta name="twitter:description" content="[^"]*"\s*\/>/i, '<meta name="twitter:description" content="' + esc(description) + '" />')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/i, '<script type="application/ld+json">' + JSON.stringify(jsonLd).replace(/</g, '\\u003c') + '</script>')
    .replace(/<div id="root">[\s\S]*?<\/div>/i, '<div id="root"><main><h1>' + esc(p.title) + '</h1><p><strong>' + esc(money(p.price)) + '</strong></p><p>' + esc(description) + '</p><p>Category: ' + esc(p.category) + '</p><p>Condition: ' + esc(p.condition) + '</p><p>Location: ' + esc(p.location) + '</p><p><a href="' + esc(site) + '">Visit Danzo to view this listing and contact the seller</a></p></main></div>');
  html = html.replaceAll('src="./assets/', 'src="/assets/').replaceAll('href="./assets/', 'href="/assets/');
  const relative = path.join('dist', 'product', String(p.id), slugify(p.title), 'index.html');
  await mkdir(path.dirname(relative), { recursive: true });
  await writeFile(relative, html);
}


const guidePages = [
  {
    path: 'how-to-buy',
    title: 'How to Buy on Danzo | Buyer Guide',
    description: 'Learn how to find products on Danzo, compare listings and contact Nigerian sellers directly by WhatsApp, call or SMS.',
    heading: 'How to buy on Danzo',
    intro: 'Danzo helps buyers discover new and used products listed by sellers across Nigeria. You can contact a seller directly to ask questions and agree on the next steps.',
    sections: [
      ['1. Find a product', 'Browse the marketplace and explore categories. Use the search and filters to narrow listings by what you need, location and price.'],
      ['2. Review the listing', 'Read the title and description carefully. Check the price, condition, location and photos. If something is unclear, ask the seller before making a decision.'],
      ['3. Contact the seller', 'Use the contact option shown on the listing, such as WhatsApp, phone call or SMS. Danzo connects you with the seller; the conversation takes place directly between you and the seller.'],
      ['4. Agree on the details', 'Confirm that the item is available, its condition, the final price, delivery or collection arrangements, and any other important details directly with the seller.'],
      ['5. Complete the exchange carefully', 'Danzo does not collect the buyer’s payment or act as an escrow service. Agree on payment and handover directly with the seller. Where possible, inspect the item before paying and choose a safe, public handover arrangement.']
    ],
    faqs: [
      ['Does Danzo take payment from buyers?', 'No. Danzo connects buyers and sellers directly. Buyers and sellers arrange payment and handover between themselves.'],
      ['Can I contact a seller before buying?', 'Yes. Use the contact options displayed on the listing to ask the seller questions and confirm the details.'],
      ['Does Danzo guarantee every listing?', 'No marketplace can remove every risk. Review listing details, ask questions and use sensible precautions before paying or collecting an item.']
    ]
  },
  {
    path: 'how-to-sell',
    title: 'How to Sell on Danzo | Seller Guide',
    description: 'Learn how to create a product listing on Danzo, add clear photos and details, submit it for review and connect with buyers across Nigeria.',
    heading: 'How to sell on Danzo',
    intro: 'Danzo gives sellers a place to showcase products to buyers across Nigeria. Buyers contact sellers directly through the contact options on each approved listing.',
    sections: [
      ['1. Create or sign in to your account', 'Open Danzo and sign in. Complete your seller profile with accurate contact and location information so buyers can reach you.'],
      ['2. Prepare your listing', 'Choose a clear product title and the correct category. State the condition, asking price and location, and write an honest description that explains the product accurately.'],
      ['3. Add clear photos', 'Upload recent photos of the actual item. Use good lighting and show the important details. Do not use photos that misrepresent the product.'],
      ['4. Submit and follow the review process', 'Submit the listing and follow the fee and payment instructions shown in your seller account. Listings are reviewed by Danzo administrators and become publicly visible only after approval.'],
      ['5. Respond to interested buyers', 'Once your approved listing is visible, buyers can contact you using the available options, including WhatsApp, call or SMS. Answer questions honestly and confirm availability before agreeing on a sale.'],
      ['6. Keep your listing accurate', 'Update the listing when details change and make it clear when an item is no longer available.']
    ],
    faqs: [
      ['When does my listing become public?', 'A submitted listing is reviewed first. It becomes publicly visible after it has been approved.'],
      ['Does Danzo process the buyer’s payment?', 'No. Danzo provides the marketplace connection. Buyers and sellers arrange payment and delivery or collection directly.'],
      ['What should I include in a listing?', 'Use an accurate title, category, condition, price, location, honest description and clear photos of the actual product.']
    ]
  }
];

for (const guide of guidePages) {
  const canonical = site + '/' + guide.path + '/';
  const sections = guide.sections.map(([heading, body]) =>
    '<section><h2>' + heading + '</h2><p>' + body + '</p></section>'
  ).join('');
  const faqs = guide.faqs.map(([question, answer]) =>
    '<section><h2>' + question + '</h2><p>' + answer + '</p></section>'
  ).join('');
  const faqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: guide.faqs.map(([question, answer]) => ({
      '@type': 'Question',
      name: question,
      acceptedAnswer: { '@type': 'Answer', text: answer }
    }))
  };
  let html = template
    .replace(/<title>[\s\S]*?<\/title>/i, '<title>' + esc(guide.title) + '</title>')
    .replace(/<meta name="description" content="[^"]*"\s*\/>/i, '<meta name="description" content="' + esc(guide.description) + '" />')
    .replace(/<link rel="canonical" href="[^"]*"\s*\/>/i, '<link rel="canonical" href="' + esc(canonical) + '" />')
    .replace(/<meta property="og:type" content="[^"]*"\s*\/>/i, '<meta property="og:type" content="article" />')
    .replace(/<meta property="og:title" content="[^"]*"\s*\/>/i, '<meta property="og:title" content="' + esc(guide.title) + '" />')
    .replace(/<meta property="og:description" content="[^"]*"\s*\/>/i, '<meta property="og:description" content="' + esc(guide.description) + '" />')
    .replace(/<meta property="og:url" content="[^"]*"\s*\/>/i, '<meta property="og:url" content="' + esc(canonical) + '" />')
    .replace(/<meta name="twitter:title" content="[^"]*"\s*\/>/i, '<meta name="twitter:title" content="' + esc(guide.title) + '" />')
    .replace(/<meta name="twitter:description" content="[^"]*"\s*\/>/i, '<meta name="twitter:description" content="' + esc(guide.description) + '" />')
    .replace('</head>', '<script type="application/ld+json">' + JSON.stringify(faqJsonLd).replace(/</g, '\\u003c') + '</script>\n  </head>')
    .replace(/<body>[\s\S]*?<\/body>/i,
      '<body><main style="max-width:760px;margin:48px auto;padding:0 20px;font-family:Arial,sans-serif;line-height:1.7;color:#202923">' +
      '<p><a href="' + site + '/">Danzo Marketplace Nigeria</a></p>' +
      '<h1>' + guide.heading + '</h1><p>' + guide.intro + '</p>' +
      sections + '<h2>Frequently asked questions</h2>' + faqs +
      '<p><a href="' + site + '/">Return to Danzo Marketplace</a></p>' +
      '</main></body>');
  html = html.replace(/<script type="module" src="[^"]+"><\/script>/i, '');
  const relative = path.join('dist', guide.path, 'index.html');
  await mkdir(path.dirname(relative), { recursive: true });
  await writeFile(relative, html);
  urls.push(canonical);
}

const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  urls.map(url => '  <url><loc>' + esc(url) + '</loc></url>').join('\n') +
  '\n</urlset>\n';
await writeFile('dist/sitemap.xml', xml);
console.log('Generated ' + seen.size + ' product landing pages and ' + urls.length + ' sitemap URLs from ' + pages + ' public API page(s).');

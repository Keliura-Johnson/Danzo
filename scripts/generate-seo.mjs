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
    products.push(...payload.items.filter(p => p && p.id && p.title && ['live', 'approved'].includes(String(p.status || '').toLowerCase()) && !p.isDemo && p.sellerId !== 'danzo-demo-seller'));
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


const publicPages = [
  {
    path: 'about',
    title: 'About Danzo Marketplace | Founder, Mission and Story',
    description: 'Learn why Keliura Johnson founded Danzo in November 2026 in Adamawa State, Nigeria, and how Danzo makes shopping more flexible through direct buyer-seller communication.',
    heading: 'About Danzo Marketplace',
    content: `
      <p class="lead">A more flexible and transparent way to buy and sell across Nigeria.</p>
      <p>Danzo is a nationwide Nigerian online marketplace created to give buyers more control over how they shop. It brings buyers and sellers together so they can communicate directly about products, prices, availability and the details that matter before agreeing on a purchase.</p>
      <h2>Why Danzo was created</h2>
      <p>Danzo was created because many traditional online shopping experiences leave buyers with limited room to speak with the person selling an item. Buyers may want to negotiate a price, ask for more information, request a particular adjustment or discuss a custom-made change. Danzo makes that conversation possible by connecting buyers directly with sellers.</p>
      <p>Instead of treating every purchase as a fixed, one-way checkout process, Danzo allows buyers to explain what they need and discuss the available options with the seller. The seller and buyer can clarify the product details and agree on the final arrangement directly.</p>
      <h2>Our mission</h2>
      <p>Our mission is to make shopping more flexible and transparent by giving buyers and sellers the freedom to communicate directly, understand each other's needs and make informed agreements.</p>
      <h2>How the marketplace works</h2>
      <p>Buyers can browse new and used products listed by sellers across Nigeria, compare prices and descriptions, and contact sellers through WhatsApp, phone call or SMS. Sellers can create listings, provide product details and photographs, and respond to interested buyers. Listings are subject to Danzo's review process before publication.</p>
      <h2>Direct communication and payment responsibility</h2>
      <p>Danzo is a marketplace for product discovery and direct communication. Danzo does not collect or hold payments for products bought from sellers, and it does not act as an escrow service or arrange delivery. Buyers and sellers discuss the final price, payment and handover directly with each other.</p>
      <h2>Safety and trust</h2>
      <p>For in-person purchases, Danzo encourages buyers to meet sellers in a public place, inspect the item and confirm that it matches the agreed details before paying the seller. Listing review and safety guidance support responsible use, but they cannot guarantee every user's identity, conduct or product quality.</p>
      <h2>Our founder</h2>
      <p>Danzo was founded by <strong>Keliura Johnson</strong>, from Adamawa State, Nigeria. The marketplace was established in <strong>November 2026</strong> with the aim of making online shopping more flexible and transparent for people across Nigeria.</p>
      <h2>Where Danzo operates</h2>
      <p>Danzo is designed for buyers and sellers nationwide in Nigeria. The marketplace helps people discover products across locations and connect directly with the seller responsible for each listing.</p>
      <p><a href="/how-to-buy/">Learn how to buy on Danzo</a> · <a href="/how-to-sell/">Learn how to sell on Danzo</a> · <a href="/contact/">Contact the Danzo team</a></p>
    `
  },
  {
    path: 'contact',
    title: 'Contact Danzo Marketplace | Official Email and Phone',
    description: 'Contact Danzo Marketplace Nigeria for business, account, listing and general support. Official email: danzobusinessline@gmail.com. Phone: 09169015103.',
    heading: 'Contact Danzo',
    content: `
      <p class="lead">Contact the Danzo team for general questions, marketplace support and business enquiries.</p>
      <h2>Official contact details</h2>
      <p><strong>Email:</strong> <a href="mailto:danzobusinessline@gmail.com">danzobusinessline@gmail.com</a></p>
      <p><strong>Phone:</strong> <a href="tel:+2349169015103">09169015103</a></p>
      <p>For account or listing support, include the email address connected to your Danzo account and a clear description of the issue. Do not send passwords, verification codes or payment card details.</p>
      <h2>Marketplace support</h2>
      <p>Danzo connects buyers and sellers directly. Questions about a product's availability, condition, custom adjustments, final price, payment or collection should be discussed with the seller through the contact options on that product listing.</p>
      <h2>Business enquiries</h2>
      <p>For partnership, business and general enquiries about Danzo Marketplace Nigeria, contact the team using the official email or phone number above.</p>
      <p><a href="/about/">Learn more about Danzo</a> · <a href="/">Return to the marketplace</a></p>
    `
  }
];

for (const page of publicPages) {
  const canonical = site + '/' + page.path + '/';
  const pageType = page.path === 'about' ? 'AboutPage' : 'ContactPage';
  const pageSchema = {
    '@context': 'https://schema.org',
    '@type': pageType,
    name: page.heading,
    url: canonical,
    description: page.description,
    isPartOf: { '@id': site + '/#website' },
    about: { '@id': site + '/#organization' },
    publisher: { '@id': site + '/#organization' }
  };
  let html = template
    .replace(/<title>[\\s\\S]*?<\\/title>/i, '<title>' + esc(page.title) + '</title>')
    .replace(/<meta name="description" content="[^"]*"\\s*\\/>/i, '<meta name="description" content="' + esc(page.description) + '" />')
    .replace(/<link rel="canonical" href="[^"]*"\\s*\\/>/i, '<link rel="canonical" href="' + esc(canonical) + '" />')
    .replace(/<meta property="og:type" content="[^"]*"\\s*\\/>/i, '<meta property="og:type" content="website" />')
    .replace(/<meta property="og:title" content="[^"]*"\\s*\\/>/i, '<meta property="og:title" content="' + esc(page.title) + '" />')
    .replace(/<meta property="og:description" content="[^"]*"\\s*\\/>/i, '<meta property="og:description" content="' + esc(page.description) + '" />')
    .replace(/<meta property="og:url" content="[^"]*"\\s*\\/>/i, '<meta property="og:url" content="' + esc(canonical) + '" />')
    .replace(/<meta name="twitter:title" content="[^"]*"\\s*\\/>/i, '<meta name="twitter:title" content="' + esc(page.title) + '" />')
    .replace(/<meta name="twitter:description" content="[^"]*"\\s*\\/>/i, '<meta name="twitter:description" content="' + esc(page.description) + '" />')
    .replace('</head>', '<script type="application/ld+json">' + JSON.stringify(pageSchema).replace(/</g, '\\\\u003c') + '</script>\\n  </head>')
    .replace(/<body>[\\s\\S]*?<\\/body>/i,
      '<body><header style="max-width:900px;margin:28px auto;padding:0 20px"><a href="/">Danzo Marketplace Nigeria</a> · <a href="/about/">About</a> · <a href="/contact/">Contact</a></header><main style="max-width:900px;margin:24px auto 56px;padding:0 20px;font-family:system-ui,sans-serif;line-height:1.75;color:#202923"><h1>' + page.heading + '</h1>' + page.content + '</main><footer style="max-width:900px;margin:0 auto 40px;padding:0 20px"><a href="/">Visit Danzo Marketplace</a></footer></body>');
  html = html.replace(/<script type="module"[^>]*><\\/script>/i, '');
  const relative = path.join('dist', page.path, 'index.html');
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

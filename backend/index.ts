import {
  router,
  json,
  error,
  db,
  storage,
  secrets,
  notifications,
} from '@appdeploy/sdk';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { DANZO_CONFIG as C } from '../danzo.config.ts';

let firebaseAdminAuth: ReturnType<typeof getAuth> | null = null;
async function getFirebaseAdminAuth() {
  if (firebaseAdminAuth) return firebaseAdminAuth;
  const names = await secrets.listSecretNames();
  if (!names.includes('FIREBASE_SERVICE_ACCOUNT_JSON')) {
    throw new Error('Firebase service account is not configured.');
  }
  const serviceAccount = JSON.parse(await secrets.readSecret('FIREBASE_SERVICE_ACCOUNT_JSON'));
  const app = getApps().length
    ? getApps()[0]
    : initializeApp({ credential: cert(serviceAccount) });
  firebaseAdminAuth = getAuth(app);
  return firebaseAdminAuth;
}
async function requireFirebaseAuth(ctx: any) {
  const headers = ctx.event?.headers || {};
  const authorization = headers.authorization || headers.Authorization || '';
  const bodyToken = (ctx.body as any)?.__firebaseToken;
  const queryToken = ctx.query?.__firebaseToken;
  const token = authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : String(bodyToken || queryToken || '');
  if (!token) {
    return fail('Sign in to continue.', 401);
  }
  try {
    const decoded = await (await getFirebaseAdminAuth()).verifyIdToken(token);
    let userId = decoded.uid;
    const email = String(decoded.email || '').trim().toLowerCase();
    if (email) {
      const emailKey = sha(email);
      const [savedLink] = await db.get<any>('firebase_user_links', [emailKey], { consistent: true });
      if (savedLink?.firebaseUid === decoded.uid && savedLink.userId) {
        userId = savedLink.userId;
      } else {
        let nextToken: string | undefined;
        let match: any = null;
        let pagesRead = 0;
        do {
          const page = await db.list<any>('users', {
            limit: 100,
            ...(nextToken ? { nextToken } : {}),
          });
          match = page.items.find((item: any) =>
            String(item.email || '').trim().toLowerCase() === email
          );
          if (match?.id) break;
          nextToken = page.nextToken;
          pagesRead += 1;
        } while (nextToken && pagesRead < 100);
        if (!match?.id && nextToken) {
          return fail('Your account data is still being matched. Please try again shortly.', 503);
        }
        if (match?.id) userId = match.id;
        const link = {
          id: emailKey,
          email,
          firebaseUid: decoded.uid,
          userId,
          updatedAt: now(),
        };
        if (savedLink) {
          await db.update('firebase_user_links', [{ id: emailKey, record: link }]);
        } else {
          await db.tx.add('firebase_user_links', [link]);
        }
      }
    }
    ctx.user = {
      userId,
      firebaseUid: decoded.uid,
      email: decoded.email || '',
      scope: 'openid email profile',
    };
  } catch (e) {
    console.warn('Firebase token verification failed.');
    return fail('Your session could not be verified. Please log in again.', 401);
  }
}
const now = () => Date.now(),
  clean = (v: any, n = 3000) =>
    String(v ?? '')
      .trim()
      .slice(0, n),
  obj = (v: any) => (v && typeof v === 'object' ? v : {});
const fail = (m: string, s = 400) => error(m, s),
  uid = () => randomBytes(16).toString('hex');
const phone = (v: string) => {
  let n = v.replace(/[^0-9+]/g, '').replace(/^\+/, '');
  if (n.startsWith('0')) n = '234' + n.slice(1);
  if (n.length === 10) n = '234' + n;
  return n;
};
const validPhone = (v: string) => /^234[0-9]{10}$/.test(v);
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
async function paystackSecret() {
  const names = await secrets.listSecretNames();
  if (!names.includes('PAYSTACK_SECRET_KEY')) throw new Error('Paystack secret key is not configured.');
  if (!names.includes('PAYSTACK_PUBLIC_KEY')) throw new Error('Paystack public key is not configured.');
  const [key, publicKey] = await Promise.all([
    secrets.readSecret('PAYSTACK_SECRET_KEY'),
    secrets.readSecret('PAYSTACK_PUBLIC_KEY'),
  ]);
  if (C.PAYSTACK_TEST_MODE && (!key.startsWith('sk_test_') || !publicKey.startsWith('pk_test_'))) {
    throw new Error('Danzo is in test mode. Configure Paystack test keys beginning with pk_test_ and sk_test_.');
  }
  return key;
}
async function paystackRequest(path: string, init: any = {}) {
  const response = await fetch('https://api.paystack.co' + path, {
    ...init,
    headers: { Authorization: 'Bearer ' + await paystackSecret(), 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok || !data.status) throw new Error(clean(data.message || 'Paystack request failed.', 250));
  return data.data;
}
async function getPayment(reference: string) {
  const [payment] = await db.get<any>('listing_payments', [reference], { consistent: true });
  return payment;
}
async function verifyPaystackReference(reference: string) {
  const payment = await getPayment(reference);
  if (!payment) throw new Error('Payment reference not found.');
  if (payment.paymentStatus === 'paid') return payment;
  if (payment.planType === 'waiver') return payment;
  const verified = await paystackRequest('/transaction/verify/' + encodeURIComponent(reference));
  if (verified.reference !== reference || verified.status !== 'success' ||
      Number(verified.amount) !== Number(payment.amountKobo) || verified.currency !== 'NGN') return payment;
  const latest = await getPayment(reference);
  if (!latest || latest.paymentStatus === 'paid') return latest || payment;
  const next = { ...latest, paymentStatus: 'paid', paidAt: now(), paystackTransactionId: String(verified.id || '') };
  await db.update('listing_payments', [{ id: reference, record: next }]);
  return next;
}
async function paymentNotice(userId: string, title: string, body: string, kind: string, listingId: string) {
  await db.tx.add('user_notifications', [{ id: uid(), userId, kind, productId: listingId, title, body, createdAt: now(), read: false }]);
}
async function approveListingPayment(payment: any) {
  const [current] = await db.get<any>('listing_payments', [payment.id], { consistent: true });
  if (!current || current.approvalStatus === 'approved') return current;
  const t = now();
  if (current.planType === 'month' || current.planType === 'sixmonth') {
    const days = current.planType === 'month' ? C.MONTH_DAYS : C.SIXMONTH_DAYS;
    const [owner] = await db.get<any>('users', [current.userId], { consistent: true });
    if (!owner) throw new Error('Plan owner was not found.');
    await db.update('users', [{ id: current.userId, record: { ...owner, planType: current.planType, planExpiresAt: t + days * 86400000, planApprovalStatus: 'approved', planApprovedAt: t } }]);
    // A confirmed plan covers every listing draft that was held for this seller.
    let nextToken: string | undefined;
    do {
      const products = await db.list<any>('products', { limit: 100, ...(nextToken ? { nextToken } : {}) });
      for (const p of products.items.filter((x: any) => x.sellerId === current.userId && ['PendingPlan', 'Draft'].includes(x.status))) {
        await db.update('products', [{ id: p.id, record: { ...p, status: 'Live', planPaymentId: current.id, rejectionReason: '' } }]);
      }
      nextToken = products.nextToken;
    } while (nextToken);
  } else if (current.listingId) {
    const [product] = await db.get<any>('products', [current.listingId], { consistent: true });
    if (product && product.sellerId === current.userId) {
      await db.update('products', [{ id: product.id, record: { ...product, status: 'Live', rejectionReason: '', paymentApprovalId: current.id } }]);
    }
  }
  const approved = { ...current, approvalStatus: 'approved', approvedBy: 'Admin', approvedAt: t, ...(current.planType === 'waiver' ? { paymentStatus: 'waiver_approved' } : {}) };
  await db.update('listing_payments', [{ id: current.id, record: approved }]);
  await paymentNotice(current.userId, current.planType === 'waiver' ? 'Waiver approved' : 'Payment approved', 'Your payment request was approved and your listing is now live.', 'payment_approved', current.listingId || '');
  return approved;
}

const signed = async (paths: string[] = []) =>
  (await storage.url(paths.filter(Boolean).slice(0, 4))).map(x => x.url);
async function profile(id: string) {
  const [p] = await db.get<any>('users', [id], { consistent: true });
  return p;
}
async function viewProduct(p: any, includeAllImages = false) {
  const [s] = await db.get<any>('users', [p.sellerId]);
  const visiblePaths = includeAllImages ? p.imagePaths : (p.imagePaths || []).slice(0, 1);
  return {
    ...p,
    images: await signed(visiblePaths),
    seller: {
      id: p.sellerId,
      name: s?.name || 'Danzo Demo Seller',
      location: s?.location || p.location,
      bio: s?.bio || '',
      memberSince: s?.createdAt || p.createdAt,
    },
  };
}
async function ensureDemo() {
  const [flag] = await db.get<any>('settings', ['demo-seeded'], {
    consistent: true,
  });
  if (flag) return;
  const t = now(),
    demo = [
      [
        'demo-01',
        'Samsung Galaxy A14',
        'Phones & Tablets',
        72000,
        'Yola',
        'Used - Good',
        'Good working condition. Demo listing — remove from Admin.',
      ],
      [
        'demo-02',
        'HP EliteBook 840 G5',
        'Laptops & Computers',
        185000,
        'Jimeta',
        'Used - Good',
        'Reliable laptop for school and everyday work. Demo listing — remove from Admin.',
      ],
      [
        'demo-03',
        'Oraimo Bluetooth Speaker',
        'Electronics',
        18000,
        'Yola',
        'New',
        'Portable speaker, demo listing.',
      ],
      [
        'demo-04',
        'Unisex Canvas Sneakers',
        'Fashion',
        12500,
        'Biu',
        'New',
        'Comfortable everyday sneakers. Demo listing.',
      ],
      [
        'demo-05',
        'Engineering Mathematics Textbook',
        'Books & Textbooks',
        6500,
        'Jimeta',
        'Used - Like new',
        'Useful textbook for students. Demo listing.',
      ],
      [
        'demo-06',
        'Study Table and Chair',
        'Hostel & Home Items',
        28000,
        'Yola',
        'Used - Good',
        'Compact hostel study set. Demo listing.',
      ],
      [
        'demo-07',
        'Pack of Local Snacks',
        'Food & Snacks',
        2500,
        'Biu',
        'New',
        'Sample snack listing. Demo listing.',
      ],
      [
        'demo-08',
        'Laptop Software Installation',
        'Services',
        5000,
        'Mubi',
        'New',
        'Student-friendly setup service. Demo listing.',
      ],
    ];
  const [ok] = await db.tx.add('settings', [
    { id: 'demo-seeded', seeded: true },
  ]);
  if (!ok) return;
  for (const x of demo) {
    await db.tx.add('products', [
      {
        id: x[0],
        sellerId: 'danzo-demo-seller',
        title: x[1],
        category: x[2],
        price: x[3],
        location: x[4],
        condition: x[5],
        description: x[6],
        imagePaths: [],
        receiptPath: '',
        status: 'Live',
        isDemo: true,
        negotiable: false,
        createdAt: t - (Number(String(x[0]).slice(-2)) || 1) * 86400000,
        expiresAt: t + C.LISTING_DURATION_DAYS * 86400000,
        views: 0,
      },
    ]);
  }
}
async function cleanupDemo() {
  const r = await db.list<any>('products', { limit: 100 });
  const demos = r.items.filter((p: any) => p.isDemo || p.sellerId === 'danzo-demo-seller');
  for (const p of demos) {
    await db.delete('products', [p.id]);
    await storage.delete([...(p.imagePaths || []), p.receiptPath].filter(Boolean));
  }
}
async function ensureGlobalSettings() {
  const [old] = await db.get<any>('settings', ['global'], { consistent: true });
  const values = {
    listingFeePercent: C.LISTING_FEE_PERCENT,
    bankName: C.BANK_NAME,
    bankAccountNumber: C.BANK_ACCOUNT_NUMBER,
    bankAccountName: C.BANK_ACCOUNT_NAME,
    listingDurationDays: C.LISTING_DURATION_DAYS,
    waiverEnabled: true,
    paymentSettingsVersion: 2,
  };
  if (!old) await db.tx.add('settings', [{ id: 'global', ...values }]);
  else if (old.paymentSettingsVersion !== 2) await db.update('settings', [{ id: 'global', record: { ...old, ...values } }]);
}
async function admin(ctx: any, allowedRoles?: string[]) {
  const token = clean(
    ctx.event?.headers?.['x-admin-token'] ||
      ctx.event?.headers?.['X-Admin-Token'] ||
      ctx.event?.queryStringParameters?.adminToken ||
      obj(ctx.body).adminToken,
    300
  );
  if (!token) return null;
  const [s] = await db.get<any>('admin_sessions', [sha(token)], { consistent: true });
  if (!s || s.expiresAt <= now()) return null;
  const session = { ...s, role: s.role || 'Founder' };
  if (allowedRoles && !allowedRoles.includes(session.role)) return null;
  return session;
}
const adminPasswordHash = (password: string, salt = randomBytes(16).toString('hex')) =>
  salt + ':' + scryptSync(password, salt, 64).toString('hex');
const adminPasswordMatches = (password: string, stored: string) => {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
async function adminAudit(session: any, action: string, target = '') {
  await db.tx.add('admin_activity', [{
    id: uid(), adminId: session?.adminId || 'legacy-founder',
    adminName: session?.name || 'Founder', role: session?.role || 'Founder',
    action: clean(action, 160), target: clean(target, 160), createdAt: now(),
  }]);
}
async function upload(file: any, path: string) {
  const data = clean(file?.data, 7000000),
    type = clean(file?.contentType, 30);
  if (
    !data ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(type) ||
    data.length > 6800000
  )
    throw new Error('Use a JPG, PNG or WebP image under 5MB.');
  const bytes = Buffer.from(data, 'base64');
  const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng = bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const isWebp = bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!(type === 'image/jpeg' && isJpeg) && !(type === 'image/png' && isPng) && !(type === 'image/webp' && isWebp))
    throw new Error('The uploaded file does not match its declared image format.');
  const [ok] = await storage.write([
    { path, content: data, contentType: type },
  ]);
  if (!ok) throw new Error('Image upload failed.');
  return path;
}
async function rate(key: string, max: number, windowMs: number) {
  const [r] = await db.get<any>('rate_limits', [key], { consistent: true });
  const item =
    r && r.resetAt > now() ? r : { count: 0, resetAt: now() + windowMs };
  if (item.count >= max) return false;
  await db.update('rate_limits', [
    { id: key, record: { count: item.count + 1, resetAt: item.resetAt } },
  ]);
  return true;
}
const adminRoutes = {
  'POST /api/admin/login': [
    async ({ body }: any) => {
      const b = obj(body), email = clean(b.email, 160).toLowerCase(), pass = clean(b.password, 300);
      if (!pass) return fail('Enter your password.');
      let identity: any = null;
      if (email) {
        const [account] = await db.get<any>('admin_accounts', [sha(email)], { consistent: true });
        if (!account || account.disabled || !adminPasswordMatches(pass, account.passwordHash))
          return fail('Email or password is incorrect.', 401);
        identity = { adminId: account.id, email: account.email, name: account.name, role: account.role };
        await db.update('admin_accounts', [{ id: account.id, record: { ...account, lastLoginAt: now() } }]);
      } else {
        const existingAdmins = await db.list<any>('admin_accounts', { limit: 100 });
        if (existingAdmins.items.some((x: any) => x.role === 'Founder' && !x.disabled))
          return fail('Founder account setup is complete. Sign in with your admin email and password.', 401);
        const names = await secrets.listSecretNames();
        if (!names.includes(C.ADMIN_PASSWORD_SECRET)) return fail('Founder setup is not available. Enter the email and password of your admin account.', 503);
        const expected = await secrets.readSecret(C.ADMIN_PASSWORD_SECRET), a = Buffer.from(pass), b2 = Buffer.from(expected);
        if (a.length !== b2.length || !timingSafeEqual(a, b2)) return fail('Incorrect admin password.', 401);
        const [founder] = await db.list<any>('admin_accounts', { limit: 100 });
        if (founder.items.some((x: any) => x.role === 'Founder' && !x.disabled))
          return fail('Founder account setup is complete. Sign in with your admin email and password.', 401);
        identity = { adminId: 'legacy-founder', email: '', name: 'Founder', role: 'Founder', legacy: true };
      }
      const token = randomBytes(32).toString('hex');
      await db.tx.add('admin_sessions', [{ id: sha(token), ...identity, expiresAt: now() + 8 * 60 * 60 * 1000 }]);
      return json({ token, admin: { name: identity.name, email: identity.email, role: identity.role } });
    },
  ],
  'GET /api/admin/me': [
    async (ctx: any) => {
      const session = await admin(ctx);
      if (!session) return fail('Admin session expired.', 401);
      return json({ admin: { id: session.adminId, name: session.name, email: session.email || '', role: session.role } });
    },
  ],
  'GET /api/admin/accounts': [
    async (ctx: any) => {
      const session = await admin(ctx, ['Founder']);
      if (!session) return fail('Founder access required.', 403);
      const rows = await db.list<any>('admin_accounts', { limit: 100 });
      return json({ items: rows.items.map((a: any) => ({ id: a.id, email: a.email, name: a.name, role: a.role, disabled: !!a.disabled, createdAt: a.createdAt, lastLoginAt: a.lastLoginAt || null })) });
    },
  ],
  'POST /api/admin/accounts': [
    async (ctx: any) => {
      const session = await admin(ctx, ['Founder']);
      if (!session) return fail('Founder access required.', 403);
      const b = obj(ctx.body), name = clean(b.name, 100), email = clean(b.email, 160).toLowerCase(), password = clean(b.password, 300), role = clean(b.role, 40);
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Enter a valid admin name and email.');
      if (password.length < 12) return fail('Admin passwords must be at least 12 characters.');
      if (!['Founder', 'Business Development', 'Social Media Advertiser', 'Listing Approver', 'Customer Care'].includes(role)) return fail('Choose a valid admin role.');
      if (role === 'Founder') {
        if (session.adminId !== 'legacy-founder') return fail('A Founder account already exists.');
        const allAdmins = await db.list<any>('admin_accounts', { limit: 100 });
        if (allAdmins.items.some((x: any) => x.role === 'Founder' && !x.disabled)) return fail('A Founder account already exists.');
      }
      const id = sha(email), [existing] = await db.get<any>('admin_accounts', [id], { consistent: true });
      if (existing) return fail('An admin account already uses this email.');
      const record = { id, email, name, role, passwordHash: adminPasswordHash(password), disabled: false, createdAt: now(), createdBy: session.adminId };
      const [saved] = await db.tx.add('admin_accounts', [record]);
      if (!saved) return fail('Could not create the admin account.');
      await adminAudit(session, 'Created admin account: ' + name + ' (' + role + ')', id);
      return json({ ok: true, account: { id, email, name, role } });
    },
  ],
  'POST /api/admin/accounts/:id/disable': [
    async (ctx: any) => {
      const session = await admin(ctx, ['Founder']);
      if (!session) return fail('Founder access required.', 403);
      const [account] = await db.get<any>('admin_accounts', [ctx.params.id], { consistent: true });
      if (!account) return fail('Admin account not found.', 404);
      await db.update('admin_accounts', [{ id: account.id, record: { ...account, disabled: !account.disabled, updatedAt: now() } }]);
      await adminAudit(session, (account.disabled ? 'Enabled' : 'Disabled') + ' admin account', account.id);
      return json({ disabled: !account.disabled });
    },
  ],
  'GET /api/admin/dashboard': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Business Development', 'Social Media Advertiser', 'Listing Approver', 'Customer Care']))) return fail('Your admin role does not have access to this section.', 403);
      const [u, p, r, alerts] = await Promise.all([
        db.list<any>('users', { limit: 100 }),
        db.list<any>('products', { limit: 100 }),
        db.list<any>('reports', { limit: 100 }),
        db.list<any>('admin_notifications', { limit: 20 }),
      ]);
      const live = p.items.filter(
        (x: any) => x.status === 'Live'
      );
      const pending = p.items.filter((x: any) => x.status === 'Pending').length;
      const openReports = r.items.filter((x: any) => x.status === 'Open').length;
      const role = (await admin(ctx))?.role;
      const common = { role, notifications: alerts.items.sort((a: any, b: any) => b.createdAt - a.createdAt).slice(0, 10) };
      if (role === 'Listing Approver') return json({ ...common, pending, live: live.length, rejected: p.items.filter((x: any) => x.status === 'Rejected').length });
      if (role === 'Customer Care') return json({ ...common, openReports, totalReports: r.items.length });
      if (role === 'Social Media Advertiser') {
        const campaigns = await db.list<any>('marketing_campaigns', { limit: 100 });
        return json({ ...common, campaigns: campaigns.items.length, plannedBudget: campaigns.items.reduce((sum: number, x: any) => sum + Number(x.budget || 0), 0) });
      }
      if (role === 'Business Development') return json({ ...common, users: u.items.length, sellers: u.items.filter((x: any) => x.role === 'seller').length, buyers: u.items.filter((x: any) => x.role === 'buyer').length, live: live.length });
      return json({
        ...common,
        users: u.items.length,
        sellers: u.items.filter((x: any) => x.role === 'seller').length,
        buyers: u.items.filter((x: any) => x.role === 'buyer').length,
        live: live.length,
        pending,
        reports: openReports,
        feesCollected: p.items.reduce((sum: number, x: any) => sum + (['Live', 'Expired', 'Sold'].includes(x.status) ? Number(x.listingFeeAmount || 0) : 0), 0),
      });
    },
  ],
  'GET /api/admin/products': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Listing Approver']))) return fail('Your admin role does not have access to this section.', 403);
      const r = await db.list<any>('products', { limit: 100 });
      return json({
        items: await Promise.all(
          r.items.map(async (p: any) => {
            const owner = await profile(p.sellerId);
            return {
              ...p,
              sellerFullName: owner?.name || 'Unknown seller',
              sellerEmail: owner?.email || '',
              sellerPhone: owner?.phone || '',
              sellerArea: owner?.area || '',
              images: await signed(p.imagePaths),
              receiptUrl: p.receiptPath ? (await signed([p.receiptPath]))[0] : '',
            };
          })
        ),
      });
    },
  ],
  'POST /api/admin/products/:id/review': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Listing Approver']))) return fail('Your admin role does not have access to this section.', 403);
      const [p] = await db.get<any>('products', [ctx.params.id]);
      if (!p) return fail('Listing not found.', 404);
      const b = obj(ctx.body);
      if (b.action === 'approve') {
        await db.update('products', [{ id: ctx.params.id, record: { ...p, status: 'Live', approvedAt: now(), rejectionReason: '' } }]);
        await db.tx.add('user_notifications', [{ id: uid(), userId: p.sellerId, kind: 'listing_approved', productId: p.id, title: 'Your product has been verified', body: p.title + ' is approved and now visible on Danzo.', createdAt: now(), read: false }]);
        try {
          await notifications.send({ userIds: [p.sellerId], notification: { title: 'Your Danzo listing is verified', body: p.title + ' is approved and now live on Danzo.', url: '/' }, data: { kind: 'listing_approved', productId: p.id } });
        } catch (e) { console.warn('Seller approval notification could not be delivered', e); }
        return json({ ok: true });
      }
      const reason = clean(b.reason, 300);
      if (!reason) return fail('A rejection reason is required.');
      await db.update('products', [{ id: ctx.params.id, record: { ...p, status: 'Rejected', rejectionReason: reason } }]);
      await db.tx.add('user_notifications', [{ id: uid(), userId: p.sellerId, kind: 'listing_rejected', productId: p.id, title: 'Listing needs changes', body: p.title + ' was not approved: ' + reason, createdAt: now(), read: false }]);
      try { await notifications.send({ userIds: [p.sellerId], notification: { title: 'Update on your Danzo listing', body: p.title + ' was not approved. Check My Listings for details.', url: '/' }, data: { kind: 'listing_rejected', productId: p.id } }); }
      catch (e) { console.warn('Seller rejection notification could not be delivered', e); }
      return json({ ok: true });
    },
  ],
  'DELETE /api/admin/products/:id': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Listing Approver']))) return fail('Your admin role does not have access to this section.', 403);
      const [p] = await db.get<any>('products', [ctx.params.id]);
      if (!p) return fail('Listing not found.', 404);
      await db.delete('products', [ctx.params.id]);
      await storage.delete(
        [...(p.imagePaths || []), p.receiptPath].filter(Boolean)
      );
      return json({ ok: true });
    },
  ],
  'GET /api/admin/reports': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Customer Care']))) return fail('Your admin role does not have access to this section.', 403);
      return json(await db.list<any>('reports', { limit: 100 }));
    },
  ],
  'POST /api/admin/reports/:id/action': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Customer Care']))) return fail('Your admin role does not have access to this section.', 403);
      const [r] = await db.get<any>('reports', [ctx.params.id]);
      if (!r) return fail('Report not found.', 404);
      if (obj(ctx.body).action === 'remove') {
        const [p] = await db.get<any>('products', [r.productId]);
        if (p) {
          await db.delete('products', [r.productId]);
          await storage.delete(
            [...(p.imagePaths || []), p.receiptPath].filter(Boolean)
          );
        }
      }
      await db.update('reports', [
        {
          id: ctx.params.id,
          record: {
            ...r,
            status: 'Closed',
            action: clean(obj(ctx.body).action, 20),
          },
        },
      ]);
      return json({ ok: true });
    },
  ],
  'GET /api/admin/users': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Business Development']))) return fail('Your admin role does not have access to this section.', 403);
      return json(await db.list<any>('users', { limit: 100 }));
    },
  ],
  'POST /api/admin/users/:id/suspend': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder']))) return fail('Your admin role does not have access to this section.', 403);
      const [u] = await db.get<any>('users', [ctx.params.id]);
      if (!u) return fail('User not found.', 404);
      await db.update('users', [
        { id: ctx.params.id, record: { ...u, suspended: !u.suspended } },
      ]);
      return json({ suspended: !u.suspended });
    },
  ],
  'GET /api/admin/settings': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder']))) return fail('Your admin role does not have access to this section.', 403);
      await ensureGlobalSettings();
      const [s] = await db.get<any>('settings', ['global']);
      return json({
        listingFeePercent: s?.listingFeePercent ?? C.LISTING_FEE_PERCENT,
        bankName: s?.bankName ?? C.BANK_NAME,
        bankAccountNumber: s?.bankAccountNumber ?? C.BANK_ACCOUNT_NUMBER,
        bankAccountName: s?.bankAccountName ?? C.BANK_ACCOUNT_NAME,
        listingDurationDays: s?.listingDurationDays ?? C.LISTING_DURATION_DAYS,
        waiverEnabled: s?.waiverEnabled !== false,
      });
    },
  ],
  'POST /api/admin/subscribe': [
    requireFirebaseAuth,
    async (ctx: any) => {
      if (!(await admin(ctx))) return fail('Admin session expired.', 401);
      await notifications.subscribeTopic({ userIds: [ctx.user!.userId], topic: 'danzo-admin' });
      return json({ ok: true });
    },
  ],
  'POST /api/support/messages': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const message = clean(obj(ctx.body).message, 2000);
      if (message.length < 8) return fail('Please enter a little more detail.');
      const user = await profile(ctx.user!.userId);
      const record = { id: uid(), userId: ctx.user!.userId, userName: user?.name || 'Danzo user', userEmail: ctx.user!.email || user?.email || '', subject: clean(obj(ctx.body).subject, 120) || 'General enquiry', message, status: 'open', createdAt: now() };
      await db.tx.add('support_messages', [record]);
      await db.tx.add('admin_notifications', [{ id: 'support:' + record.id, kind: 'support_message', title: 'New customer message', body: record.subject + ' — ' + record.userName, createdAt: now(), read: false }]);
      return json({ ok: true, id: record.id });
    },
  ],
  'GET /api/notifications': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const r = await db.list<any>('user_notifications', { limit: 100 });
      return json({ items: r.items.filter((n: any) => n.userId === ctx.user!.userId).sort((a: any, b: any) => b.createdAt - a.createdAt).slice(0, 20) });
    },
  ],
  'PUT /api/admin/settings': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder']))) return fail('Your admin role does not have access to this section.', 403);
      const b = obj(ctx.body),
        record = {
          listingFeePercent: C.LISTING_FEE_PERCENT,
          bankName: clean(b.bankName, 60) || C.BANK_NAME,
          bankAccountNumber: clean(b.bankAccountNumber, 30),
          bankAccountName: clean(b.bankAccountName, 100),
          listingDurationDays: Math.max(1, Math.min(365, Number(b.listingDurationDays) || C.LISTING_DURATION_DAYS)),
          waiverEnabled: b.waiverEnabled !== false,
          paymentSettingsVersion: 2,
        };
      const [old] = await db.get<any>('settings', ['global']);
      if (old)
        await db.update('settings', [
          { id: 'global', record: { ...old, ...record } },
        ]);
      else await db.tx.add('settings', [{ id: 'global', ...record }]);
      return json({ ok: true });
    },
  ],
  'GET /api/admin/partnerships': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Business Development']))) return fail('Your admin role does not have access to partnerships.', 403);
      const rows = await db.list<any>('business_partnerships', { limit: 100 });
      return json({ items: rows.items.sort((a: any, b: any) => b.createdAt - a.createdAt) });
    },
  ],
  'POST /api/admin/partnerships': [
    async (ctx: any) => {
      const session = await admin(ctx, ['Founder', 'Business Development']);
      if (!session) return fail('Your admin role does not have access to partnerships.', 403);
      const b = obj(ctx.body), name = clean(b.name, 120), contact = clean(b.contact, 160), notes = clean(b.notes, 1000);
      if (!name) return fail('Enter a partner or organisation name.');
      const record = { id: uid(), name, contact, notes, status: clean(b.status, 40) || 'Prospect', createdAt: now(), createdBy: session.adminId };
      await db.tx.add('business_partnerships', [record]);
      await adminAudit(session, 'Added business partnership record', record.id);
      return json({ ok: true, partnership: record });
    },
  ],
  'GET /api/admin/campaigns': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Social Media Advertiser']))) return fail('Your admin role does not have access to campaigns.', 403);
      const rows = await db.list<any>('marketing_campaigns', { limit: 100 });
      return json({ items: rows.items.sort((a: any, b: any) => b.createdAt - a.createdAt) });
    },
  ],
  'POST /api/admin/campaigns': [
    async (ctx: any) => {
      const session = await admin(ctx, ['Founder', 'Social Media Advertiser']);
      if (!session) return fail('Your admin role does not have access to campaigns.', 403);
      const b = obj(ctx.body), name = clean(b.name, 120), channel = clean(b.channel, 60), url = clean(b.url, 500), budget = Number(b.budget || 0);
      if (!name || !channel || !Number.isFinite(budget) || budget < 0) return fail('Enter a campaign name, channel and valid budget.');
      const record = { id: uid(), name, channel, url, budget, status: clean(b.status, 20) || 'Planned', notes: clean(b.notes, 500), createdAt: now(), createdBy: session.adminId, createdByName: session.name };
      await db.tx.add('marketing_campaigns', [record]);
      await adminAudit(session, 'Created marketing campaign', record.id);
      return json({ ok: true, campaign: record });
    },
  ],
  'GET /api/admin/activity': [
    async (ctx: any) => {
      const session = await admin(ctx, ['Founder']);
      if (!session) return fail('Founder access required.', 403);
      const rows = await db.list<any>('admin_activity', { limit: 100 });
      return json({ items: rows.items.sort((a: any, b: any) => b.createdAt - a.createdAt) });
    },
  ],
  'GET /api/admin/support': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder', 'Customer Care']))) return fail('Your admin role does not have access to support.', 403);
      const rows = await db.list<any>('support_messages', { limit: 100 });
      return json({ items: rows.items.sort((a: any, b: any) => b.createdAt - a.createdAt) });
    },
  ],
  'POST /api/admin/support/:id/reply': [
    async (ctx: any) => {
      const session = await admin(ctx, ['Founder', 'Customer Care']);
      if (!session) return fail('Your admin role does not have access to support.', 403);
      const [message] = await db.get<any>('support_messages', [ctx.params.id], { consistent: true });
      if (!message) return fail('Message not found.', 404);
      const reply = clean(obj(ctx.body).reply, 2000);
      if (!reply) return fail('Enter a reply.');
      const updated = { ...message, reply, repliedAt: now(), repliedBy: session.name, status: 'replied' };
      await db.update('support_messages', [{ id: message.id, record: updated }]);
      await db.tx.add('user_notifications', [{ id: uid(), userId: message.userId, kind: 'support_reply', title: 'Danzo support replied', body: reply.slice(0, 240), createdAt: now(), read: false }]);
      await adminAudit(session, 'Replied to customer support message', message.id);
      return json({ ok: true });
    },
  ],
};
export const handler = router({

  'POST /api/listing-drafts': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const seller = await profile(ctx.user!.userId);
      if (!seller || seller.role !== 'seller' || seller.suspended) return fail('A seller account is required.', 403);
      if (!validPhone(seller.phone)) return fail('Add a WhatsApp number to your profile first.');
      const b = obj(ctx.body), title = clean(b.title, 90), description = clean(b.description, 3000);
      const price = Number(b.price), category = clean(b.category, 80), alternativePhone = phone(clean(b.alternativePhone, 30));
      const images = Array.isArray(b.images) ? b.images.slice(0, 2) : [];
      if (!validPhone(alternativePhone) || alternativePhone === seller.phone) return fail('Enter a valid alternative Nigerian phone number different from your profile WhatsApp number.');
      if (!title || !description || !Number.isSafeInteger(price) || price <= 0 || !C.CATEGORIES.includes(category as any)) return fail('Check title, category, whole-naira price and description.');
      if (images.length !== 2) return fail('Add exactly two product photos.');
      const id = uid(), paths: string[] = [];
      try {
        for (let i = 0; i < images.length; i++) paths.push(await upload(images[i], 'products/' + id + '/' + i));
        const payments = await db.list<any>('listing_payments', { limit: 100 });
        const planPending = payments.items.some((p: any) => p.userId === ctx.user!.userId && ['month', 'sixmonth'].includes(p.planType) && p.approvalStatus === 'pending' && ['pending', 'paid'].includes(p.paymentStatus));
        const active = seller.planApprovalStatus === 'approved' && Number(seller.planExpiresAt) > now();
        const product = { id, sellerId: ctx.user!.userId, title, description, price, category, condition: C.CONDITIONS.includes(b.condition) ? b.condition : 'Used - Good', location: clean(b.location || seller.location, 120), alternativePhone, negotiable: !!b.negotiable, imagePaths: paths, receiptPath: '', status: active ? 'Pending' : planPending ? 'PendingPlan' : 'Draft', rejectionReason: '', createdAt: now(), views: 0, isDemo: false };
        const [saved] = await db.tx.add('products', [product]);
        if (!saved) throw new Error('Could not save product draft.');
        if (active) return json({ listingId: id, submitted: true, planActiveUntil: seller.planExpiresAt, message: 'Your plan is active until ' + new Date(seller.planExpiresAt).toLocaleDateString('en-NG') + '. Listing submitted for approval.' });
        if (planPending) return json({ listingId: id, planPending: true, message: 'Your plan payment is pending admin verification. This listing is held until the plan is approved.' });
        return json({ listingId: id, needsPayment: true });
      } catch (e) { await storage.delete(paths); throw e; }
    },
  ],
  'POST /api/payments/initialize': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const b = obj(ctx.body), listingId = clean(b.listingId, 100), planType = clean(b.planType, 20);
      const [product] = await db.get<any>('products', [listingId], { consistent: true });
      if (!product || product.sellerId !== ctx.user!.userId || !['Draft'].includes(product.status)) return fail('Saved listing draft not found.', 404);
      const owner = await profile(ctx.user!.userId);
      if (owner?.planApprovalStatus === 'approved' && Number(owner.planExpiresAt) > now()) return fail('Your plan is already active until ' + new Date(owner.planExpiresAt).toLocaleDateString('en-NG') + '.');
      const rows = await db.list<any>('listing_payments', { limit: 100 });
      const pendingPlan = rows.items.find((p: any) => p.userId === ctx.user!.userId && ['month', 'sixmonth'].includes(p.planType) && ['pending', 'paid'].includes(p.paymentStatus) && p.approvalStatus === 'pending');
      if (pendingPlan && ['month', 'sixmonth'].includes(planType)) return fail('Your plan payment is pending admin verification.');
      const existing = rows.items.find((p: any) => p.userId === ctx.user!.userId && p.listingId === listingId && p.paymentStatus === 'pending');
      if (existing?.authorizationUrl) return json({ authorizationUrl: existing.authorizationUrl, reference: existing.reference, reused: true });
      let amount = 0;
      if (planType === 'month') amount = C.MONTH_PRICE;
      else if (planType === 'sixmonth') amount = C.SIXMONTH_PRICE;
      else if (planType === 'listing') amount = Math.ceil(Number(product.price) * C.PER_LISTING_PERCENT / 100);
      else return fail('Choose a valid payment option.');
      if (!Number.isSafeInteger(amount) || amount <= 0) return fail('Invalid payment amount.');
      const reference = 'DANZO_' + uid();
      const record = { id: reference, reference, userId: ctx.user!.userId, userEmail: ctx.user!.email || owner?.email, planType, listingId, amount, amountKobo: amount * 100, currency: 'NGN', paymentStatus: 'pending', approvalStatus: 'pending', createdAt: now() };
      const [saved] = await db.tx.add('listing_payments', [record]);
      if (!saved) return fail('Could not create payment record.');
      try {
        const result = await paystackRequest('/transaction/initialize', { method: 'POST', body: JSON.stringify({ email: record.userEmail, amount: record.amountKobo, reference, currency: 'NGN', callback_url: C.PAYSTACK_CALLBACK_URL, metadata: { userId: record.userId, listingId, planType } }) });
        await db.update('listing_payments', [{ id: reference, record: { ...record, authorizationUrl: result.authorization_url, accessCode: result.access_code } }]);
        if (planType === 'month' || planType === 'sixmonth') {
          await db.update('users', [{ id: ctx.user!.userId, record: { ...owner, planType, planApprovalStatus: 'pending', planPaymentReference: reference } }]);
        }
        return json({ authorizationUrl: result.authorization_url, reference });
      } catch (e: any) {
        await db.update('listing_payments', [{ id: reference, record: { ...record, paymentStatus: 'initialization_failed', failureReason: clean(e.message, 200) } }]);
        return fail(e.message || 'Could not initialize Paystack.', 502);
      }
    },
  ],
  'POST /api/payments/waiver': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const [settings] = await db.get<any>('settings', ['global'], { consistent: true });
      if (settings?.waiverEnabled === false) return fail('Waiver requests are temporarily unavailable. Please choose a payment option.', 403);
      const listingId = clean(obj(ctx.body).listingId, 100);
      const [product] = await db.get<any>('products', [listingId], { consistent: true });
      if (!product || product.sellerId !== ctx.user!.userId || product.status !== 'Draft') return fail('Saved listing draft not found.', 404);
      const reference = 'WAIVER_' + listingId;
      const [old] = await db.get<any>('listing_payments', [reference], { consistent: true });
      if (old) return json({ ok: true });
      const record = { id: reference, reference, userId: ctx.user!.userId, userEmail: ctx.user!.email, planType: 'waiver', listingId, amount: 0, amountKobo: 0, currency: 'NGN', paymentStatus: 'waiver_requested', approvalStatus: 'pending', createdAt: now() };
      await db.tx.add('listing_payments', [record]);
      await db.update('products', [{ id: listingId, record: { ...product, status: 'WaiverPending' } }]);
      const [existingNotice] = await db.get<any>('admin_notifications', ['waiver:' + listingId], { consistent: true });
      if (!existingNotice) {
        await db.tx.add('admin_notifications', [{
          id: 'waiver:' + listingId,
          kind: 'waiver_request',
          productId: listingId,
          sellerId: ctx.user!.userId,
          title: 'New listing-fee waiver request',
          body: 'A seller requested a waiver for ' + clean(product.title, 120) + '.',
          createdAt: now(),
          read: false,
        }]);
      }
      return json({ ok: true });
    },
  ],
  'GET /api/payments/mine': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const rows = await db.list<any>('listing_payments', { limit: 100 });
      const mine = rows.items.filter((p: any) => p.userId === ctx.user!.userId);
      for (const p of mine.filter((x: any) => x.paymentStatus === 'pending' && x.planType !== 'waiver')) {
        try { await verifyPaystackReference(p.reference); } catch { /* user can manually retry */ }
      }
      const fresh = await db.list<any>('listing_payments', { limit: 100 });
      return json({ items: fresh.items.filter((p: any) => p.userId === ctx.user!.userId).sort((a: any, b: any) => b.createdAt - a.createdAt) });
    },
  ],
  'POST /api/payments/verify': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const reference = clean(obj(ctx.body).reference, 120), payment = await getPayment(reference);
      if (!payment || payment.userId !== ctx.user!.userId) return fail('Payment not found.', 404);
      const updated = await verifyPaystackReference(reference);
      return json({ payment: updated, message: updated?.paymentStatus === 'paid' ? 'Payment received. Waiting for admin verification.' : 'Paystack has not confirmed this payment yet.' });
    },
  ],
  'GET /api/paystack/callback': [
    async (ctx: any) => {
      const reference = clean(ctx.query.reference, 120);
      if (!reference) return fail('Payment reference is missing.');
      try { const p = await verifyPaystackReference(reference); return json({ ok: true, paymentStatus: p.paymentStatus, approvalStatus: p.approvalStatus }); }
      catch (e: any) { return fail(clean(e.message, 200), 400); }
    },
  ],
  'POST /api/paystack/webhook': [
    async (ctx: any) => {
      const headers = ctx.event?.headers || {}, signature = headers['x-paystack-signature'] || headers['X-Paystack-Signature'] || '';
      const raw = ctx.event?.isBase64Encoded ? Buffer.from(ctx.event.body || '', 'base64') : Buffer.from(String(ctx.event?.body || ''));
      if (!signature) return fail('Invalid webhook signature.', 401);
      const expected = createHmac('sha512', await paystackSecret()).update(raw).digest('hex');
      const a = Buffer.from(String(signature)), b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return fail('Invalid webhook signature.', 401);
      const event = JSON.parse(raw.toString('utf8'));
      if (event.event === 'charge.success' && event.data?.reference) {
        const p = await getPayment(clean(event.data.reference, 120));
        if (p && p.paymentStatus !== 'paid' && event.data.status === 'success' &&
            Number(event.data.amount) === Number(p.amountKobo) && event.data.currency === 'NGN') {
          const latest = await getPayment(p.reference);
          if (latest && latest.paymentStatus !== 'paid') {
            await db.update('listing_payments', [{ id: latest.id, record: {
              ...latest, paymentStatus: 'paid', paidAt: now(),
              paystackTransactionId: String(event.data.id || ''), webhookConfirmed: true,
            } }]);
          }
        }
      }
      return json({ received: true });
    },
  ],
  'GET /api/admin/payments': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder']))) return fail('Your admin role does not have access to this section.', 403);
      const rows = await db.list<any>('listing_payments', { limit: 100 });
      const items = await Promise.all(rows.items.sort((a: any, b: any) => b.createdAt - a.createdAt).map(async (p: any) => {
        const [owner, productRows] = await Promise.all([profile(p.userId), p.listingId ? db.get<any>('products', [p.listingId]) : Promise.resolve([null])]);
        return { ...p, ownerName: owner?.name || 'Unknown user', ownerEmail: owner?.email || p.userEmail || '', productTitle: productRows[0]?.title || 'Listing unavailable' };
      }));
      return json({ items });
    },
  ],
  'POST /api/admin/payments/:reference/recheck': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder']))) return fail('Your admin role does not have access to this section.', 403);
      try { return json({ payment: await verifyPaystackReference(clean(ctx.params.reference, 120)) }); }
      catch (e: any) { return fail(clean(e.message, 200), 400); }
    },
  ],
  'POST /api/admin/payments/:reference/action': [
    async (ctx: any) => {
      if (!(await admin(ctx, ['Founder']))) return fail('Your admin role does not have access to this section.', 403);
      const reference = clean(ctx.params.reference, 120), action = clean(obj(ctx.body).action, 20), payment = await getPayment(reference);
      if (!payment) return fail('Payment record not found.', 404);
      if (action === 'approve') {
        if (payment.planType !== 'waiver' && payment.paymentStatus !== 'paid') return fail('Paystack has not verified this payment.');
        if (payment.approvalStatus !== 'pending') return fail('This item has already been reviewed.');
        await approveListingPayment(payment);
        return json({ ok: true });
      }
      if (action === 'reject' || action === 'decline') {
        const reason = clean(obj(ctx.body).reason, 300) || 'Please contact Danzo support for assistance.';
        const next = { ...payment, paymentStatus: payment.planType === 'waiver' ? 'waiver_declined' : 'rejected', approvalStatus: 'rejected', rejectionReason: reason, rejectedBy: 'Admin', rejectedAt: now() };
        await db.update('listing_payments', [{ id: reference, record: next }]);
        if (payment.planType === 'month' || payment.planType === 'sixmonth') {
          const [owner] = await db.get<any>('users', [payment.userId]);
          if (owner) await db.update('users', [{ id: payment.userId, record: { ...owner, planApprovalStatus: 'rejected' } }]);
          let nextToken: string | undefined;
          do {
            const rows = await db.list<any>('products', { limit: 100, ...(nextToken ? { nextToken } : {}) });
            for (const p of rows.items.filter((x: any) => x.sellerId === payment.userId && x.status === 'PendingPlan')) await db.update('products', [{ id: p.id, record: { ...p, status: 'Draft', rejectionReason: reason } }]);
            nextToken = rows.nextToken;
          } while (nextToken);
        } else if (payment.listingId) {
          const [p] = await db.get<any>('products', [payment.listingId]);
          if (p) await db.update('products', [{ id: p.id, record: { ...p, status: 'Draft', rejectionReason: reason } }]);
        }
        await paymentNotice(payment.userId, payment.planType === 'waiver' ? 'Waiver declined' : 'Payment rejected', reason + ' You can choose a payment option again from My Listings.', 'payment_rejected', payment.listingId || '');
        return json({ ok: true });
      }
      return fail('Choose approve or reject.');
    },
  ],
  'GET /api/health': [async () => json({ ok: true })],
  'GET /api/config': [
    async () => {
      await ensureGlobalSettings();
      const [s] = await db.get<any>('settings', ['global']);
      return json({
        categories: C.CATEGORIES,
        locations: C.LOCATIONS,
        conditions: C.CONDITIONS,
        listingFeePercent: s?.listingFeePercent ?? C.LISTING_FEE_PERCENT,
        bankName: s?.bankName ?? C.BANK_NAME,
        bankAccountNumber: s?.bankAccountNumber ?? C.BANK_ACCOUNT_NUMBER,
        bankAccountName: s?.bankAccountName ?? C.BANK_ACCOUNT_NAME,
        listingDurationDays: s?.listingDurationDays ?? C.LISTING_DURATION_DAYS,
        waiverEnabled: s?.waiverEnabled !== false,
      });
    },
  ],
  'GET /api/products': [
    async ({ query }: any) => {
      await cleanupDemo();
      const r = await db.list<any>('products', {
        limit: 100,
        ...(query.nextToken ? { nextToken: clean(query.nextToken, 4000) } : {}),
      });
      const q = clean(query.q, 120).toLowerCase(),
        cat = clean(query.category, 80),
        loc = clean(query.location, 80),
        min = Number(query.min) || 0,
        max = Number(query.max) || Number.MAX_SAFE_INTEGER;
      const items = r.items.filter(
        (p: any) =>
          p.status === 'Live' &&
          !p.isDemo &&
          p.sellerId !== 'danzo-demo-seller' &&
          (!q || (p.title + ' ' + p.description).toLowerCase().includes(q)) &&
          (!cat || p.category === cat) &&
          (!loc || p.location === loc) &&
          p.price >= min &&
          p.price <= max
      );
      items.sort((a: any, b: any) =>
        query.sort === 'low'
          ? a.price - b.price
          : query.sort === 'high'
            ? b.price - a.price
            : b.createdAt - a.createdAt
      );
      return json({
        items: await Promise.all(items.map(viewProduct)),
        count: items.length,
        nextToken: r.nextToken || null,
      });
    },
  ],
  'GET /api/seo/products': [
    async ({ query }: any) => {
      await cleanupDemo();
      const r = await db.list<any>('products', {
        limit: 100,
        ...(query.nextToken ? { nextToken: clean(query.nextToken, 4000) } : {}),
      });
      const items = r.items
        .filter((p: any) => p.status === 'Live' && !p.isDemo && p.sellerId !== 'danzo-demo-seller')
        .map((p: any) => ({ id: p.id, title: p.title, description: p.description, price: p.price, category: p.category, condition: p.condition, location: p.location, sellerId: p.sellerId, status: p.status }));
      return json({ items, count: items.length, nextToken: r.nextToken || null });
    },
  ],
  'GET /api/products/:id': [
    async (ctx: any) => {
      const [p] = await db.get<any>('products', [ctx.params.id]);
      if (!p || p.status !== 'Live')
        return fail('Listing not found.', 404);
      await db.tx.update(
        'products',
        [{ id: ctx.params.id, record: { views: (p.views || 0) + 1 } }],
        { patch: true }
      );
      return json(await viewProduct(p, true));
    },
  ],
  'GET /api/products/:id/contact': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const [p] = await db.get<any>('products', [ctx.params.id]);
      if (!p || p.status !== 'Live') return fail('Listing not found.', 404);
      const s = await profile(p.sellerId),
        contactPhone = s?.phone;
      if (!s || s.suspended || !validPhone(contactPhone))
        return fail('Seller contact is unavailable.', 404);
      return json({ phone: contactPhone });
    },
  ],
  'GET /api/me': [
    requireFirebaseAuth,
    async (ctx: any) =>
      json({
        profile: await profile(ctx.user!.userId),
        email: ctx.user!.email,
      }),
  ],
  'POST /api/profile': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const b = obj(ctx.body),
        name = clean(b.name, 80),
        role = b.role === 'seller' ? 'seller' : 'buyer',
        ph = phone(clean(b.phone, 30));
      if (!name) return fail('Full name is required.');
      if (role === 'seller' && !validPhone(ph))
        return fail('Enter a valid Nigerian WhatsApp number.');
      const old = await profile(ctx.user!.userId),
        record = {
          name,
          email: ctx.user!.email || clean(b.email, 150),
          role,
          phone: role === 'seller' ? ph : '',
          location: clean(b.location, 120),
          area: clean(b.area, 120),
          bio: clean(b.bio, 240),
          createdAt: old?.createdAt || now(),
          suspended: old?.suspended || false,
        };
      if (old)
        await db.update('users', [
          { id: ctx.user!.userId, record: { ...old, ...record } },
        ]);
      else await db.tx.add('users', [{ id: ctx.user!.userId, ...record }]);
      if (ctx.user!.email && ctx.user!.firebaseUid) {
        const email = String(ctx.user!.email).trim().toLowerCase();
        const id = sha(email);
        const link = {
          id,
          email,
          firebaseUid: ctx.user!.firebaseUid,
          userId: ctx.user!.userId,
          updatedAt: now(),
        };
        const [existingLink] = await db.get<any>('firebase_user_links', [id], { consistent: true });
        if (existingLink) {
          await db.update('firebase_user_links', [{ id, record: link }]);
        } else {
          await db.tx.add('firebase_user_links', [link]);
        }
      }
      return json({ profile: record });
    },
  ],
  'PUT /api/profile': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const old = await profile(ctx.user!.userId);
      if (!old) return fail('Create your profile first.', 404);
      const b = obj(ctx.body),
        ph = old.role === 'seller' ? phone(clean(b.phone, 30)) : '';
      if (!clean(b.name, 80) || (old.role === 'seller' && !validPhone(ph)))
        return fail('Check your name and WhatsApp number.');
      const next = {
        ...old,
        name: clean(b.name, 80),
        phone: ph,
        location: clean(b.location, 120),
        area: clean(b.area, 120),
        bio: clean(b.bio, 240),
      };
      await db.update('users', [{ id: ctx.user!.userId, record: next }]);
      return json({ profile: next });
    },
  ],
  'DELETE /api/account': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const userId = ctx.user!.userId;
      const readAll = async (table: string) => {
        const rows: any[] = [];
        let nextToken: string | undefined;
        do {
          const page = await db.list<any>(table, {
            limit: 100,
            ...(nextToken ? { nextToken } : {}),
          });
          rows.push(...page.items);
          nextToken = page.nextToken;
        } while (nextToken);
        return rows;
      };
      const allProducts = await readAll('products');
      const ownedProducts = allProducts.filter((p: any) => p.sellerId === userId);
      const productIds = new Set(ownedProducts.map((p: any) => p.id));
      const [savedRows, notificationRows, reportRows, adminRows, receiptRows] = await Promise.all([
        readAll('saved_items'),
        readAll('user_notifications'),
        readAll('reports'),
        readAll('admin_notifications'),
        readAll('receipt_hashes'),
      ]);
      const saved = savedRows.filter((r: any) => r.userId === userId || productIds.has(r.productId));
      const userNotifications = notificationRows.filter((r: any) => r.userId === userId);
      const reports = reportRows.filter((r: any) => r.userId === userId || productIds.has(r.productId));
      const adminNotifications = adminRows.filter((r: any) => r.sellerId === userId || productIds.has(r.productId));
      const receipts = receiptRows.filter((r: any) => productIds.has(r.listingId));
      const paths = ownedProducts.flatMap((p: any) => [...(p.imagePaths || []), p.receiptPath].filter(Boolean));
      if (paths.length) await storage.delete(paths);
      const removeRows = async (table: string, rows: any[]) => {
        const ids = rows.map((r: any) => r.id).filter(Boolean);
        for (let i = 0; i < ids.length; i += 100) {
          await db.delete(table, ids.slice(i, i + 100));
        }
      };
      await Promise.all([
        removeRows('products', ownedProducts),
        removeRows('saved_items', saved),
        removeRows('user_notifications', userNotifications),
        removeRows('reports', reports),
        removeRows('admin_notifications', adminNotifications),
        removeRows('receipt_hashes', receipts),
      ]);
      await db.delete('users', [userId]);
      if (ctx.user!.email) {
        const emailKey = sha(String(ctx.user!.email).trim().toLowerCase());
        await db.delete('firebase_user_links', [emailKey]);
      }
      try {
        await (await getFirebaseAdminAuth()).deleteUser(ctx.user!.firebaseUid);
      } catch (e) {
        console.error('Danzo data was deleted, but Firebase account deletion failed.');
        return fail('Your Danzo data was deleted, but account closure could not finish. Please contact Danzo support before creating another account.', 502);
      }
      return json({ ok: true, deletedProducts: ownedProducts.length, firebaseAccountDeleted: true });
    },
  ],
  'POST /api/products': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const s = await profile(ctx.user!.userId);
      if (!s || s.role !== 'seller' || s.suspended)
        return fail('A seller account is required.', 403);
      if (!validPhone(s.phone))
        return fail('Add a WhatsApp number to your profile first.');
      const b = obj(ctx.body),
        title = clean(b.title, 90),
        desc = clean(b.description, 3000),
        price = Number(b.price),
        category = clean(b.category, 80),
        altPhone = phone(clean(b.alternativePhone, 30)),
        imgs = Array.isArray(b.images) ? b.images.slice(0, 2) : [];
      if (!validPhone(altPhone) || altPhone === s.phone)
        return fail('Enter a valid alternative Nigerian phone number different from your profile WhatsApp number.');
      if (
        !title ||
        !desc ||
        !Number.isFinite(price) ||
        price <= 0 ||
        !C.CATEGORIES.includes(category as any)
      )
        return fail('Check title, category, price and description.');
      if (imgs.length !== 2 || !b.receipt)
        return fail('Add exactly two product photos and a payment receipt.');
      const receiptData = clean(b.receipt.data, 6800000);
      if (!receiptData) return fail('Receipt image is required.');
      const receiptHash = sha(receiptData),
        [duplicate] = await db.get<any>('receipt_hashes', [receiptHash], {
          consistent: true,
        });
      if (duplicate) return fail('This receipt image has already been used.');
      const lid = uid(),
        paths: string[] = [],
        listingFeeAmount = Math.ceil(price * C.LISTING_FEE_PERCENT / 100);
      try {
        for (let i = 0; i < imgs.length; i++)
          paths.push(await upload(imgs[i], 'products/' + lid + '/' + i));
        const receiptPath = await upload(b.receipt, 'receipts/' + lid);
        const [rh] = await db.tx.add('receipt_hashes', [
          { id: receiptHash, listingId: lid, createdAt: now() },
        ]);
        if (!rh) throw new Error('This receipt image has already been used.');
        const [saved] = await db.tx.add('products', [
          {
            id: lid,
            sellerId: ctx.user!.userId,
            title,
            description: desc,
            price,
            listingFeeAmount,
            listingFeePercent: C.LISTING_FEE_PERCENT,
            category,
            condition: C.CONDITIONS.includes(b.condition)
              ? b.condition
              : 'Used - Good',
            location: clean(b.location || s.location, 120),
            alternativePhone: altPhone,
            negotiable: !!b.negotiable,
            imagePaths: paths,
            receiptPath,
            status: 'Pending',
            rejectionReason: '',
            createdAt: now(),
            views: 0,
            isDemo: false,
          },
        ]);
        if (!saved) throw new Error('Could not save listing.');
        await db.tx.add('admin_notifications', [{ id: uid(), kind: 'listing_submitted', productId: lid, sellerId: ctx.user!.userId, title: 'New listing awaiting approval', body: title + ' is waiting for review.', createdAt: now(), read: false }]);
        try {
          await notifications.sendToTopic({ topic: 'danzo-admin', notification: { title: 'New Danzo listing', body: title + ' is waiting for approval.', url: '/admin' }, data: { kind: 'listing_submitted', productId: lid } });
        } catch (e) { console.warn('Admin listing notification could not be delivered', e); }
        return json({ id: lid, status: 'Pending', listingFeeAmount });
      } catch (e) {
        await storage.delete(paths);
        throw e;
      }
    },
  ],
  'GET /api/my-products': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const r = await db.list<any>('products', { limit: 100 });
      const items = r.items.filter((p: any) => p.sellerId === ctx.user!.userId);
      return json({
        items: await Promise.all(
          items.map(async (p: any) => ({
            ...p,
            images: await signed(p.imagePaths),
          }))
        ),
      });
    },
  ],
  'PUT /api/products/:id': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const [p] = await db.get<any>('products', [ctx.params.id]);
      if (!p || p.sellerId !== ctx.user!.userId)
        return fail('You can only edit your own listings.', 403);
      if (!['Pending', 'Live'].includes(p.status))
        return fail('This listing cannot be edited.');
      const b = obj(ctx.body),
        next = {
          ...p,
          title: clean(b.title ?? p.title, 90),
          description: clean(b.description ?? p.description, 3000),
          price: Number(b.price ?? p.price),
          category: clean(b.category ?? p.category, 80),
          condition: clean(b.condition ?? p.condition, 80),
          location: clean(b.location ?? p.location, 120),
          alternativePhone: phone(clean(b.alternativePhone ?? p.alternativePhone ?? '', 30)),
          negotiable:
            b.negotiable === undefined ? p.negotiable : !!b.negotiable,
        };
      if (!next.title || !next.description || !Number.isFinite(next.price) || next.price <= 0 ||
          !C.CATEGORIES.includes(next.category as any) || !C.CONDITIONS.includes(next.condition as any))
        return fail('Check the product title, description, price, category and condition.');
      if (!validPhone(next.alternativePhone) || next.alternativePhone === (await profile(ctx.user!.userId))?.phone)
        return fail('Enter a valid alternative Nigerian phone number different from your WhatsApp number.');
      await db.update('products', [{ id: ctx.params.id, record: next }]);
      return json({ ok: true });
    },
  ],
  'POST /api/products/:id/sold': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const [p] = await db.get<any>('products', [ctx.params.id]);
      if (!p || p.sellerId !== ctx.user!.userId)
        return fail('Not your listing.', 403);
      await db.update('products', [
        { id: ctx.params.id, record: { ...p, status: 'Sold', soldAt: now() } },
      ]);
      return json({ ok: true });
    },
  ],
  'DELETE /api/products/:id': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const [p] = await db.get<any>('products', [ctx.params.id]);
      if (!p || p.sellerId !== ctx.user!.userId)
        return fail('Not your listing.', 403);
      await db.delete('products', [ctx.params.id]);
      await storage.delete(
        [...(p.imagePaths || []), p.receiptPath].filter(Boolean)
      );
      return json({ ok: true });
    },
  ],
  'POST /api/reports': [
    requireFirebaseAuth,
    async (ctx: any) => {
      if (!(await rate('reports-' + ctx.user!.userId, 5, 86400000)))
        return fail('Daily report limit reached.', 429);
      const b = obj(ctx.body),
        reason = clean(b.reason, 80);
      if (
        ![
          'Scam/fraud',
          'Wrong category',
          'Already sold',
          'Offensive content',
          'Other',
        ].includes(reason)
      )
        return fail('Choose a report reason.');
      await db.tx.add('reports', [
        {
          id: uid(),
          productId: clean(b.productId, 100),
          userId: ctx.user!.userId,
          reason,
          note: clean(b.note, 500),
          status: 'Open',
          createdAt: now(),
        },
      ]);
      return json({ ok: true });
    },
  ],
  'GET /api/saved': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const r = await db.list<any>('saved_items', { limit: 100 }),
        mine = r.items.filter((x: any) => x.userId === ctx.user!.userId);
      const items = await Promise.all(
        mine.map(async (x: any) => {
          const [p] = await db.get<any>('products', [x.productId]);
          return p
            ? {
                ...p,
                available: p.status === 'Live',
                images: await signed(p.imagePaths),
              }
            : { id: x.productId, available: false };
        })
      );
      return json({ items });
    },
  ],
  'POST /api/saved/:id': [
    requireFirebaseAuth,
    async (ctx: any) => {
      const key = sha(ctx.user!.userId + ':' + ctx.params.id),
        [old] = await db.get<any>('saved_items', [key]);
      if (old) await db.delete('saved_items', [key]);
      else
        await db.tx.add('saved_items', [
          { id: key, userId: ctx.user!.userId, productId: ctx.params.id },
        ]);
      return json({ saved: !old });
    },
  ],
  ...adminRoutes,
});

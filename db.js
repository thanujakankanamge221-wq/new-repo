/* ===== Firestore data layer for SakinduStore =====
   All functions are async — call with await. Requires firebase-init.js loaded first.
   Errors are NOT swallowed here — they propagate to the caller so real problems
   (permissions, network, misconfigured rules) can be shown to the user instead
   of silently failing. */

/* ---- IMAGE STORAGE ----
   Pictures (base64 data URLs) are stored once in the images database (collection `images`, document id =
   hash of the picture, so the same picture is never stored twice). Whatever holds the picture keeps a short
   reference "img:<id>". Reading resolves references back to data URLs, so the rest of the site is unchanged.
   Plain data URLs that are still embedded in old records keep working untouched. */
const IMG_TOKEN = 'img:';
const IMAGE_CONFIG_KEYS = ['games', 'adBanners', 'eventBanners', 'upcomingEvent', 'accounts', 'ffRegionPackages', 'ffImageOverrides', 'reseller', 'offers'];
const imgMem = {};          // token -> data URL (this page)
const imgKnown = {};        // ids already confirmed stored (this page)
function isDataImage(v){ return typeof v === 'string' && v.indexOf('data:image/') === 0 && v.length > 1500; }
function isImgToken(v){ return typeof v === 'string' && v.indexOf(IMG_TOKEN) === 0 && v.length < 80; }
function hashImage(str){                                   // cyrb53 — fast, 53-bit
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for(let i = 0, ch; i < str.length; i++){
    ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 'h' + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + '-' + str.length.toString(36);
}
async function fsSaveImage(dataUrl){
  const id = hashImage(dataUrl), token = IMG_TOKEN + id;
  imgMem[token] = dataUrl;
  if(!imgKnown[id]){
    const ref = colFor('images').doc(id);
    const snap = await ref.get();
    if(!snap.exists) await ref.set({ dataUrl, createdAt: new Date().toISOString() });
    imgKnown[id] = true;
  }
  return token;
}
/* pictures are content-addressed (the id is a hash of the picture), so they can be cached on the device FOREVER:
   memory -> IndexedDB (survives closing the browser) -> sessionStorage -> network. Repeat visits show every image instantly. */
let _idbP = null;
function idbOpen(){
  if(_idbP) return _idbP;
  _idbP = new Promise(res => {
    try{
      const rq = indexedDB.open('sk_img_cache', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('img');
      rq.onsuccess = () => res(rq.result); rq.onerror = () => res(null); rq.onblocked = () => res(null);
    }catch(e){ res(null); }
  });
  return _idbP;
}
async function idbGetImg(id){
  const db_ = await idbOpen(); if(!db_) return null;
  return new Promise(res => { try{ const r = db_.transaction('img').objectStore('img').get(id); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); }catch(e){ res(null); } });
}
async function idbPutImg(id, url){
  const db_ = await idbOpen(); if(!db_) return;
  try{ db_.transaction('img', 'readwrite').objectStore('img').put(url, id); }catch(e){}
}
async function fsLoadImage(token){
  if(imgMem[token]) return imgMem[token];
  const id = token.slice(IMG_TOKEN.length);
  const cached = await idbGetImg(id);                                   // persistent device cache (IndexedDB)
  if(cached){ imgMem[token] = cached; return cached; }
  try{ const c = sessionStorage.getItem('img_' + id); if(c){ imgMem[token] = c; idbPutImg(id, c); return c; } }catch(e){}
  const snap = await colFor('images').doc(id).get();
  if(!snap.exists) return null;
  const url = snap.data().dataUrl;
  imgMem[token] = url;
  idbPutImg(id, url);
  return url;
}
/* deep-copy `val`, replacing every embedded picture by a reference (returns the new value) */
async function externalizeImages(val, stats){
  if(isDataImage(val)){ if(stats) stats.images++; return fsSaveImage(val); }
  if(Array.isArray(val)){ const out = []; for(const x of val) out.push(await externalizeImages(x, stats)); return out; }
  if(val && typeof val === 'object'){ const out = {}; for(const k of Object.keys(val)) out[k] = await externalizeImages(val[k], stats); return out; }
  return val;
}
function collectTokens(val, set){
  if(isImgToken(val)) set.add(val);
  else if(Array.isArray(val)) val.forEach(x => collectTokens(x, set));
  else if(val && typeof val === 'object') Object.keys(val).forEach(k => collectTokens(val[k], set));
  return set;
}
function applyTokens(val, map){
  if(isImgToken(val)) return map[val] || null;
  if(Array.isArray(val)) return val.map(x => applyTokens(x, map));
  if(val && typeof val === 'object'){ const out = {}; Object.keys(val).forEach(k => { out[k] = applyTokens(val[k], map); }); return out; }
  return val;
}
/* deep-copy `val`, replacing every reference by the picture it points to */
async function resolveImages(val){
  const tokens = Array.from(collectTokens(val, new Set()));
  if(!tokens.length) return val;
  const map = {};
  const load = async t => { try{ map[t] = await fsLoadImage(t); }catch(e){ console.error('[db] image load failed', t, e); map[t] = null; } };
  await Promise.all(tokens.map(load));
  const missed = tokens.filter(t => !map[t]);                          // one retry for pictures that failed / were not ready yet
  if(missed.length){ await new Promise(r => setTimeout(r, 700)); await Promise.all(missed.map(load)); }
  return applyTokens(val, map);
}

/* ---- Generic single-document config store (games, videos, redeemCodes, priceOverrides, reviews, store) ---- */
/* The documents that only DRAW the page (game list, banners, event, image overrides) are kept for 60 s in sessionStorage, so pressing
   Back or opening the next page doesn't re-download them. Prices, store status, codes etc. are never cached. Admin pages never use it. */
const CFG_CACHE_KEYS = ['games', 'adBanners', 'eventBanners', 'upcomingEvent', 'ffImageOverrides'];
const CFG_CACHE_MS = 60000;
const CFG_CACHE_ON = !/admin/i.test((self.location && self.location.pathname) || '');
function cfgCacheGet(key){
  if(!CFG_CACHE_ON || CFG_CACHE_KEYS.indexOf(key) < 0) return undefined;
  try{ const o = JSON.parse(sessionStorage.getItem('cfg1_' + key) || 'null'); if(o && Date.now() - o.t < CFG_CACHE_MS) return o; }catch(e){}
  return undefined;
}
function cfgCachePut(key, exists, v){ if(CFG_CACHE_ON && CFG_CACHE_KEYS.indexOf(key) >= 0){ try{ sessionStorage.setItem('cfg1_' + key, JSON.stringify({ t: Date.now(), e: exists, v })); }catch(e){} } }
async function fsGetConfig(key, defaultVal){
  const hit = cfgCacheGet(key);
  let exists, v;
  if(hit){ exists = hit.e; v = hit.v; }
  else {
    const snap = await cfgDb(key).collection('config').doc(key).get();
    exists = snap.exists; v = exists ? snap.data().value : undefined;
    cfgCachePut(key, exists, v);
  }
  if(!exists) return defaultVal;
  return IMAGE_CONFIG_KEYS.indexOf(key) >= 0 ? resolveImages(v) : v;
}
async function fsSetConfig(key, value){
  try{ sessionStorage.removeItem('cfg1_' + key); }catch(e){}
  if(IMAGE_CONFIG_KEYS.indexOf(key) >= 0) value = await externalizeImages(value);
  await cfgDb(key).collection('config').doc(key).set({ value });
}

/* ---- Orders ---- */
async function fsGetOrders(){
  const snap = await colFor('orders').orderBy('id','desc').get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _docId: d.id }));
}
/* ---- Payment proofs (receipt screenshots) live in their own collection / database so order documents stay small.
   Orders and wallet requests keep only `proofId`. Old records that still contain `receipt` keep working. ---- */
async function fsSaveProof(dataUrl, meta){
  const ref = await colFor('proofs').add(Object.assign({ dataUrl, createdAt: new Date().toISOString() }, meta || {}));
  return ref.id;
}
async function fsGetProof(id){
  const snap = await colFor('proofs').doc(id).get();
  return snap.exists ? snap.data() : null;
}
async function fsDeleteProof(id){ try{ await colFor('proofs').doc(id).delete(); }catch(e){} }
/* Moves `receipt` (base64) out of an order/request object into the proofs DB. Returns the proofId or null. */
async function moveReceiptToProofs(obj, kind){
  if(!obj.receipt) return null;
  const id = await fsSaveProof(obj.receipt, { kind, name: obj.receiptName || '', ref: obj.id || null, phone: obj.userPhone || obj.phone || '' });
  delete obj.receipt; obj.proofId = id;
  return id;
}
async function fsAddOrder(order){
  const o = Object.assign({}, order);
  const proofId = await moveReceiptToProofs(o, 'order');
  try{ await colFor('orders').add(o); }
  catch(e){ if(proofId) await fsDeleteProof(proofId); throw e; }
}
async function fsUpdateOrder(docId, data){
  await colFor('orders').doc(docId).update(data);
}
async function fsDeleteOrder(docId){
  const ref = colFor('orders').doc(docId);
  try{ const snap = await ref.get(); if(snap.exists && snap.data().proofId) await fsDeleteProof(snap.data().proofId); }catch(e){}
  await ref.delete();
}

/* ---- Users (doc ID = phone number) ---- */
async function fsGetUsers(){
  const snap = await db.collection('users').get();
  const obj = {};
  snap.docs.forEach(d => { obj[d.id] = d.data(); });
  return obj;
}
async function fsGetUser(phone){
  const snap = await db.collection('users').doc(phone).get();
  return snap.exists ? snap.data() : null;
}
async function fsSetUser(phone, data){
  if(isDataImage(data.avatar)) data = Object.assign({}, data, { avatar: await fsSaveImage(data.avatar) });
  await db.collection('users').doc(phone).set(data);
}

/* patch a user document (keeps every other field). Pictures go to the images database. */
async function fsMergeUser(phone, patch){
  if(isDataImage(patch.avatar)) patch = Object.assign({}, patch, { avatar: await fsSaveImage(patch.avatar) });
  await db.collection('users').doc(phone).set(patch, { merge: true });
}
/* ---------- Referral-point wallet codes ----------
   "Get Wallet": turns the customer's referral points (1 point = Rs. 1) into ONE personal, auto-generated, single-use code.
   The code lives in collection `pointCodes` (doc id = the code, so two codes can never be the same). Typing it into
   Wallet -> Redeem Code credits the money. Only the customer it was generated for can redeem it. */
function genPointCode(){
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';           // no 0/O/1/I confusion
  const rnd = n => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return 'REF-' + rnd(4) + '-' + rnd(4);
}
async function fsCreatePointCode(phone, earned, minPts){
  for(let attempt = 0; attempt < 5; attempt++){
    const code = genPointCode();
    const uRef = db.collection('users').doc(phone), cRef = db.collection('pointCodes').doc(code);
    try{
      return await db.runTransaction(async tx => {
        const u = await tx.get(uRef), c = await tx.get(cRef);
        if(c.exists) throw dbErr('dup', 'dup');
        if(!u.exists) throw dbErr('nouser', 'User not found');
        const used = u.data().pointsRedeemed || 0;
        const avail = Math.floor(round2(earned - used));
        if(avail < minPts) throw dbErr('nopoints', 'Not enough points');
        tx.set(uRef, { pointsRedeemed: round2(used + avail) }, { merge: true });
        tx.set(cRef, { code, phone, amount: avail, used: false, createdAt: new Date().toISOString() });
        return { code, amount: avail, redeemed: round2(used + avail) };
      });
    }catch(e){ if(e.code !== 'dup') throw e; }
  }
  throw dbErr('dup', 'Could not generate a unique code, try again');
}
async function fsGetMyPointCodes(phone){
  const snap = await db.collection('pointCodes').where('phone', '==', phone).get();
  return snap.docs.map(x => x.data()).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
/* returns null if no such code exists; otherwise credits the wallet atomically and returns { amount, balance } */
async function fsRedeemPointCode(code, phone){
  const cRef = db.collection('pointCodes').doc(code), wRef = db.collection('wallets').doc(phone);
  return db.runTransaction(async tx => {
    const c = await tx.get(cRef);
    if(!c.exists) return null;
    const x = c.data();
    if(x.phone !== phone) throw dbErr('notowner', 'This code belongs to another account');
    if(x.used) throw dbErr('used', 'Code already used');
    const w = await tx.get(wRef);
    const bal = round2(((w.exists ? w.data().balance : 0) || 0) + x.amount);
    tx.set(wRef, { balance: bal }, { merge: true });
    tx.update(cRef, { used: true, usedAt: new Date().toISOString() });
    return { amount: x.amount, balance: bal };
  });
}
/* find an existing account by Google uid / e-mail (Google sign-in) -> { phone, ...user } or null */
async function fsFindUserBySocial(field, uid, email){         // field: 'googleUid' | 'appleUid'
  let snap = await db.collection('users').where(field, '==', uid).limit(1).get();
  if(snap.empty && email){
    for(const e of [...new Set([email, email.toLowerCase()])]){
      snap = await db.collection('users').where('email', '==', e).limit(1).get();
      if(!snap.empty) break;
    }
  }
  if(snap.empty) return null;
  return Object.assign({}, snap.docs[0].data(), { phone: snap.docs[0].id });
}
async function fsFindUserByGoogle(uid, email){ return fsFindUserBySocial('googleUid', uid, email); }

/* ---- Wallets (doc ID = phone number, or 'guest') ---- */
async function fsGetWalletBalance(key){
  const snap = await db.collection('wallets').doc(key).get();
  return snap.exists ? (snap.data().balance || 0) : 0;
}
async function fsSetWalletBalance(key, balance){
  await db.collection('wallets').doc(key).set({ balance }, { merge: true });
}
async function fsGetAllWallets(){
  const snap = await db.collection('wallets').get();
  const obj = {};
  snap.docs.forEach(d => { obj[d.id] = d.data().balance || 0; });
  return obj;
}

/* ---- Two wallet types per customer ----
   'ez'   = EZ Cash / Redeem Wallet  -> stored in the original `balance` field (so old balances keep working)
   'bank' = Bank Wallet              -> stored in `bankBalance` (paying from it adds a 0.75% processing charge) */
function walletField(type){ return type === 'coins' ? 'coinBalance' : 'balance'; }   // ONE wallet: ez / bank -> balance, Sakindu Coins -> coinBalance
function dbErr(code, message){ const e = new Error(message || code); e.code = code; return e; }
function round2(n){ return Math.round(Number((n * 100).toPrecision(12))) / 100; }   // half-up, immune to 7.575*100 = 757.4999999

async function fsGetAllWalletDocs(){
  const snap = await db.collection('wallets').get();
  const obj = {};
  snap.docs.forEach(d => { const x = d.data(); obj[d.id] = { ez: round2((x.balance || 0) + (x.bankBalance || 0)), bank: 0, coins: x.coinBalance || 0 }; });
  return obj;
}
async function fsGetWalletBalances(key){
  const snap = await db.collection('wallets').doc(key).get();
  const x = snap.exists ? snap.data() : {};
  return { ez: round2((x.balance || 0) + (x.bankBalance || 0)), bank: 0, coins: x.coinBalance || 0 };     // the old Bank Wallet money counts as part of the one wallet
}
/* moves any leftover Bank Wallet money into the single wallet (runs once when a customer opens the site) */
async function fsMergeLegacyBank(key){
  const ref = db.collection('wallets').doc(key);
  return db.runTransaction(async tx => {
    const s = await tx.get(ref); if(!s.exists) return 0;
    const x = s.data(), old = x.bankBalance || 0;
    if(old > 0){ tx.set(ref, { balance: round2((x.balance || 0) + old), bankBalance: 0 }, { merge: true }); }
    return old;
  });
}
/* ONE spendable balance = main `balance` + old `bankBalance` (the old Bank Wallet is merged into the main field the first time money is spent). */
async function fsGetTotalBalance(key){
  const b = await fsGetWalletBalances(key);
  return round2(b.ez + b.bank);
}
/* Atomic add/subtract on ONE wallet ('ez' | 'bank' | 'coins'). Throws code 'insufficient' if it would go below 0. Returns that wallet's new balance. */
async function fsAdjustWallet(key, type, delta){
  const ref = db.collection('wallets').doc(key);
  const field = walletField(type);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const x = snap.exists ? snap.data() : {};
    const legacy = field === 'balance' ? (x.bankBalance || 0) : 0;          // old Bank Wallet money is folded into the one wallet
    const cur = (x[field] || 0) + legacy;
    const next = round2(cur + delta);
    if(next < 0) throw dbErr('insufficient', 'Insufficient wallet balance');
    tx.set(ref, legacy ? { [field]: next, bankBalance: 0 } : { [field]: next }, { merge: true });
    return next;
  });
}

async function fsGetWalletDoc(key){
  const snap = await db.collection('wallets').doc(key).get();
  return snap.exists ? snap.data() : { balance: 0 };
}

async function fsMergeWalletDoc(key, data){
  await db.collection('wallets').doc(key).set(data, { merge: true });
}

/* ---- Wallet Recharge Requests (customer submits amount+receipt, admin approves) ---- */
async function fsGetWalletRequests(){
  const snap = await db.collection('walletRequests').orderBy('id','desc').get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _docId: d.id }));
}
async function fsAddWalletRequest(req){
  const r = Object.assign({}, req);
  const original = r.receipt;
  let proofId = null;
  try{ proofId = await moveReceiptToProofs(r, 'walletRequest'); }
  catch(e){
    /* the images database refused / is unreachable -> keep the (already compressed) slip inside the request itself so the deposit still goes through */
    console.warn('[SakinduStore] proofs database failed, storing the slip inside the request', e);
    if(original && original.length < 900000){ r.receipt = original; delete r.proofId; }
    else throw e;
  }
  try{ await db.collection('walletRequests').add(r); }
  catch(e){ if(proofId) await fsDeleteProof(proofId); throw e; }
}
/* deposit reference numbers must be unique — the same payment can't be submitted twice */
async function fsWalletReferenceExists(ref){
  const snap = await db.collection('walletRequests').where('reference','==',String(ref)).limit(1).get();
  return !snap.empty;
}
async function fsGetMyWalletRequests(phone){
  const snap = await db.collection('walletRequests').where('phone','==',phone).get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _docId: d.id })).sort((a,b) => b.id - a.id);
}
async function fsUpdateWalletRequest(docId, data){
  await db.collection('walletRequests').doc(docId).update(data);
}


/* =====================================================================
   SHELL TOPUP  (separate accounts, shell balance, redeem pins)
   ===================================================================== */

/* ---- Shell users (doc ID = lower-cased email) — separate from SakinduStore users ---- */
async function fsGetShellUser(email){
  const snap = await db.collection('shellUsers').doc(email).get();
  return snap.exists ? snap.data() : null;
}
async function fsCreateShellUser(email, data){
  const ref = db.collection('shellUsers').doc(email);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if(snap.exists) throw dbErr('exists', 'Account already exists');
    tx.set(ref, data);
  });
}
async function fsGetShellUsers(){
  const snap = await db.collection('shellUsers').get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _email: d.id }));
}
async function fsAdjustShells(email, delta){
  const ref = db.collection('shellUsers').doc(email);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if(!snap.exists) throw dbErr('nouser', 'User not found');
    const next = (snap.data().shells || 0) + delta;
    if(next < 0) throw dbErr('insufficient', 'Not enough shells');
    tx.update(ref, { shells: next });
    return next;
  });
}

/* ---- Shell orders (paid with shells, not money) ---- */
async function fsGetShellOrders(){
  const snap = await colFor('shellOrders').orderBy('id','desc').get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _docId: d.id }));
}
async function fsPlaceShellOrder(email, order){
  // 1) take the shells (atomic, main DB)   2) save the order (orders DB)   — if 2 fails, give the shells back
  const userRef = db.collection('shellUsers').doc(email);
  const newBal = await db.runTransaction(async tx => {
    const snap = await tx.get(userRef);
    if(!snap.exists) throw dbErr('nouser', 'User not found');
    const bal = snap.data().shells || 0;
    if(bal < order.totalShells) throw dbErr('insufficient', 'Not enough shells');
    tx.update(userRef, { shells: bal - order.totalShells });
    return bal - order.totalShells;
  });
  try{ await colFor('shellOrders').add(order); }
  catch(e){ try{ await fsAdjustShells(email, order.totalShells); }catch(e2){ console.error('[db] shell refund after failed order also failed', e2); } throw e; }
  return newBal;
}
async function fsGetMyShellOrders(email){
  const snap = await colFor('shellOrders').where('email','==',email).get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _docId: d.id })).sort((a,b) => b.id - a.id);
}
async function fsUpdateShellOrder(docId, data){
  await colFor('shellOrders').doc(docId).update(data);
}
async function fsRejectShellOrder(docId){
  // 1) mark Rejected (orders DB, atomic)  2) refund the shells (main DB)  3) clear the pending flag
  const orderRef = colFor('shellOrders').doc(docId);
  const o = await orderRef.firestore.runTransaction(async tx => {
    const snap = await tx.get(orderRef);
    if(!snap.exists) throw dbErr('noorder', 'Order not found');
    const d = snap.data();
    if(d.status === 'Rejected' && !d.refundPending) return null;
    if(d.status !== 'Rejected') tx.update(orderRef, { status: 'Rejected', refunded: true, refundPending: true });
    return d;
  });
  if(!o) return;
  try{ await fsAdjustShells(o.email, o.totalShells); }
  catch(e){ if(e.code !== 'nouser') throw e; }
  await orderRef.update({ refundPending: false });
}

/* ---- Redeem pins (doc ID = the pin code itself, so a code can never be duplicated)
   status: available -> (reserved) -> sold -> redeemed ---- */
function pinId(code){ return String(code || '').trim().toUpperCase(); }
async function fsGetPins(){
  const snap = await db.collection('shellPins').get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _id: d.id }));
}
async function fsGetAvailablePins(){
  const snap = await db.collection('shellPins').where('status','==','available').get();
  return snap.docs.map(d => Object.assign({}, d.data(), { _id: d.id }));
}
async function fsAddPin(code, shells, price){
  const id = pinId(code);
  const ref = db.collection('shellPins').doc(id);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if(snap.exists) throw dbErr('exists', 'Duplicate code');
    tx.set(ref, { code: id, shells, price, status: 'available', createdAt: new Date().toISOString() });
  });
}
async function fsDeletePin(id){
  await db.collection('shellPins').doc(id).delete();
}
/* ---- Shell pin STOCK: the admin sets Shells + Price + how many are in stock; the CODE is generated when a customer buys.
   Code format SHELL-TOPUP-XXXX-XXXX-XXXX (A-Z, 2-9 — no 0/O/1/I). The generated pin is stored in `shellPins` exactly like a
   normal pin (status sold), so Shell Topup's Redeem box accepts it with no other change. ---- */
const SHELL_PIN_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genShellPinCode(){
  const seg = () => { const a = new Uint32Array(4); (self.crypto || window.crypto).getRandomValues(a); return Array.from(a, n => SHELL_PIN_CHARS[n % SHELL_PIN_CHARS.length]).join(''); };
  return 'SHELL-TOPUP-' + seg() + '-' + seg() + '-' + seg();
}
function pinStockRef(){ return db.collection('config').doc('shellPinStock'); }
function pinStockList(snap){ return ((snap.exists && snap.data().value && snap.data().value.list) || []).map(x => Object.assign({}, x)); }
async function fsGetPinStock(){ return pinStockList(await pinStockRef().get()); }
async function fsAddPinStock(shells, price, qty){
  return db.runTransaction(async tx => {
    const list = pinStockList(await tx.get(pinStockRef()));
    const it = list.find(x => x.shells === shells && Number(x.price) === Number(price));
    if(it) it.stock = (it.stock || 0) + qty; else list.push({ id: 's' + Date.now(), shells, price, stock: qty });
    tx.set(pinStockRef(), { value: { list } });
  });
}
async function fsSetPinStock(id, stock){
  return db.runTransaction(async tx => {
    const list = pinStockList(await tx.get(pinStockRef()));
    const it = list.find(x => x.id === id); if(!it) return;
    it.stock = Math.max(0, stock); tx.set(pinStockRef(), { value: { list } });
  });
}
async function fsDeletePinStock(id){
  return db.runTransaction(async tx => {
    const list = pinStockList(await tx.get(pinStockRef())).filter(x => x.id !== id);
    tx.set(pinStockRef(), { value: { list } });
  });
}
/* claim ONE generated pin: stock -1, new pin doc, and (wallet payments) the money is taken — all in one atomic step */
async function claimGeneratedPin(opts, orderRef){
  for(let attempt = 0; attempt < 4; attempt++){
    const code = genShellPinCode(), pRef = db.collection('shellPins').doc(code);
    try{
      return await db.runTransaction(async tx => {
        const sSnap = await tx.get(pinStockRef()), pSnap = await tx.get(pRef);
        const wRef = opts.walletType ? db.collection('wallets').doc(opts.walletKey) : null;
        const wSnap = wRef ? await tx.get(wRef) : null;
        if(pSnap.exists) throw dbErr('codeclash');
        const list = pinStockList(sSnap);
        const it = list.find(x => x.shells === opts.shells && Number(x.price) === Number(opts.price) && x.stock > 0);
        if(!it) throw dbErr('soldout', 'Sold out');
        it.stock -= 1;
        const now = new Date().toISOString();
        const base = { code, shells: opts.shells, price: opts.price, generated: true, stockId: it.id, createdAt: now, orderId: orderRef.id };
        if(wRef){
          const field = walletField(opts.walletType);
          const cur = wSnap.exists ? (wSnap.data()[field] || 0) : 0;
          if(cur < opts.totalCharge) throw dbErr('insufficient', 'Insufficient wallet balance');
          opts.balanceBefore = cur; opts.balanceAfter = round2(cur - opts.totalCharge);
          tx.set(wRef, { [field]: opts.balanceAfter }, { merge: true });
          tx.set(pRef, Object.assign(base, { status: 'sold', soldTo: opts.order.userPhone, soldAt: now }));
        } else {
          tx.set(pRef, Object.assign(base, { status: 'reserved', reservedFor: opts.order.userPhone, reservedAt: now }));
        }
        tx.set(pinStockRef(), { value: { list } });
        return { id: code, ref: pRef, code, delivered: !!wRef, generated: true, stockId: it.id };
      });
    } catch(e){ if(e.code === 'codeclash') continue; throw e; }
  }
  throw dbErr('soldout', 'Could not generate a code, try again');
}
/* Customer redeems a pin they bought -> shells go to their Shell Topup account. */
async function fsRedeemPin(code, email){
  const pinRef = db.collection('shellPins').doc(pinId(code));
  const userRef = db.collection('shellUsers').doc(email);
  return db.runTransaction(async tx => {
    const pSnap = await tx.get(pinRef);
    const uSnap = await tx.get(userRef);
    if(!pSnap.exists) throw dbErr('invalid', 'Invalid pin');
    if(!uSnap.exists) throw dbErr('nouser', 'User not found');
    const pin = pSnap.data();
    if(pin.status === 'redeemed') throw dbErr('used', 'Pin already redeemed');
    if(pin.status !== 'sold') throw dbErr('invalid', 'Pin not active');
    const bal = (uSnap.data().shells || 0) + pin.shells;
    tx.update(pinRef, { status: 'redeemed', redeemedBy: email, redeemedAt: new Date().toISOString() });
    tx.update(userRef, { shells: bal });
    return { added: pin.shells, balance: bal };
  });
}
async function fsBuyPin(opts){
  const stock = await fsGetPinStock().catch(() => []);
  const useStock = stock.some(x => x.shells === opts.shells && Number(x.price) === Number(opts.price) && x.stock > 0);
  const q = useStock ? { empty: false, docs: [] } : await db.collection('shellPins').where('status','==','available')
    .where('shells','==',opts.shells).where('price','==',opts.price).limit(5).get();
  if(q.empty) throw dbErr('soldout', 'Sold out');
  const orderRef = colFor('orders').doc();            // id is generated locally, nothing is written yet
  let claimed = null;
  // STEP 1 (main DB, atomic): claim one pin (generated from stock, or a ready-made one) and, for wallet payments, take the money
  if(useStock) claimed = await claimGeneratedPin(opts, orderRef);
  for(const cand of q.docs){
    try{
      claimed = await db.runTransaction(async tx => {
        const pinSnap = await tx.get(cand.ref);
        if(!pinSnap.exists || pinSnap.data().status !== 'available') throw dbErr('taken');
        const pin = pinSnap.data();
        const now = new Date().toISOString();
        if(opts.walletType){
          const wRef = db.collection('wallets').doc(opts.walletKey);
          const wSnap = await tx.get(wRef);
          const field = walletField(opts.walletType);
          const cur = wSnap.exists ? (wSnap.data()[field] || 0) : 0;
          if(cur < opts.totalCharge) throw dbErr('insufficient', 'Insufficient wallet balance');
          opts.balanceBefore = cur; opts.balanceAfter = round2(cur - opts.totalCharge);
          tx.set(wRef, { [field]: opts.balanceAfter }, { merge: true });
          tx.update(cand.ref, { status: 'sold', soldTo: opts.order.userPhone, soldAt: now, orderId: orderRef.id });
          return { id: cand.id, ref: cand.ref, code: pin.code, delivered: true };
        }
        tx.update(cand.ref, { status: 'reserved', reservedFor: opts.order.userPhone, reservedAt: now, orderId: orderRef.id });
        return { id: cand.id, ref: cand.ref, code: pin.code, delivered: false };
      });
      break;
    } catch(e){ if(e.code === 'taken') continue; throw e; }
  }
  if(!claimed) throw dbErr('soldout', 'Sold out');
  // STEP 2 (orders + proofs DBs): record the order. If this fails, undo step 1 so no money / pin is lost.
  const order = Object.assign({}, opts.order);
  if(opts.balanceAfter != null){ order.balanceBefore = opts.balanceBefore; order.balanceAfter = opts.balanceAfter; }
  let proofId = null;
  try{
    proofId = await moveReceiptToProofs(order, 'order');
    const doc = Object.assign(order, claimed.delivered
      ? { status: 'Approved', pinCode: claimed.code, pinDocId: claimed.id }
      : { status: 'Processing', pinDocId: claimed.id });
    let lastErr = null;
    for(let i = 0; i < 3; i++){
      try{ await orderRef.set(doc); lastErr = null; break; }catch(e){ lastErr = e; }
    }
    if(lastErr) throw lastErr;
  } catch(e){
    if(proofId) await fsDeleteProof(proofId);
    try{
      await db.runTransaction(async tx => {
        const reads = [await tx.get(claimed.ref)];
        const sSnap = claimed.generated ? await tx.get(pinStockRef()) : null;
        let wRef = null, wSnap = null;
        if(opts.walletType){ wRef = db.collection('wallets').doc(opts.walletKey); wSnap = await tx.get(wRef); }
        if(claimed.generated){                                   // a generated pin is simply thrown away and the stock goes back
          const list = pinStockList(sSnap), it = list.find(x => x.id === claimed.stockId);
          if(it) it.stock = (it.stock || 0) + 1;
          tx.delete(claimed.ref); tx.set(pinStockRef(), { value: { list } });
        } else
        tx.update(claimed.ref, { status: 'available', soldTo: firebase.firestore.FieldValue.delete(), soldAt: firebase.firestore.FieldValue.delete(),
          reservedFor: firebase.firestore.FieldValue.delete(), reservedAt: firebase.firestore.FieldValue.delete(), orderId: firebase.firestore.FieldValue.delete() });
        if(wRef){
          const field = walletField(opts.walletType);
          tx.set(wRef, { [field]: round2((wSnap.exists ? (wSnap.data()[field] || 0) : 0) + opts.totalCharge) }, { merge: true });
        }
      });
    } catch(e2){ console.error('[db] could not undo pin purchase after order failure', e2); }
    throw e;
  }
  return { pinCode: claimed.delivered ? claimed.code : null, delivered: claimed.delivered };
}
async function fsApprovePinOrder(orderDocId){
  const oRef = colFor('orders').doc(orderDocId);
  const oSnap = await oRef.get();
  if(!oSnap.exists) throw dbErr('noorder');
  const o = oSnap.data();
  // main DB: reserved -> sold (safe to repeat)
  const pRef = db.collection('shellPins').doc(o.pinDocId);
  const code = await db.runTransaction(async tx => {
    const pSnap = await tx.get(pRef);
    if(!pSnap.exists) throw dbErr('nopin', 'Pin missing');
    const p = pSnap.data();
    if(p.status === 'reserved') tx.update(pRef, { status: 'sold', soldTo: o.userPhone, soldAt: new Date().toISOString() });
    else if(!(p.status === 'sold' && p.soldTo === o.userPhone)) throw dbErr('badpin', 'Pin is not reserved for this order');
    return p.code;
  });
  // orders DB
  await oRef.update({ status: 'Approved', pinCode: code });
}
async function fsRejectOrderSafe(orderDocId){
  // 1) mark Rejected (orders DB, atomic)  2) refund wallet / free the reserved pin (main DB, atomic)  3) clear pending flag
  const oRef = colFor('orders').doc(orderDocId);
  const o = await oRef.firestore.runTransaction(async tx => {
    const snap = await tx.get(oRef);
    if(!snap.exists) throw dbErr('noorder');
    const d = snap.data();
    if(d.status === 'Rejected'){ return d.refundPending ? Object.assign({}, d, { _retry: true }) : null; }
    const refund = (d.walletType && d.userPhone && !d.refunded && d.status === 'Processing') ? (d.totalCharged || d.amount) : 0;
    tx.update(oRef, { status: 'Rejected', refunded: !!refund, refundPending: !!(refund || ((d.pinDocId || d.rareDocId) && d.status === 'Processing')) });
    return Object.assign({}, d, { _refund: refund });
  });
  if(!o) return { refunded: 0, walletType: null };
  const refund = o._retry ? ((o.walletType && o.userPhone && o.refunded) ? (o.totalCharged || o.amount) : 0) : (o._refund || 0);
  const releasePin = !!(o.pinDocId && (o._retry || o.status === 'Processing'));
  const releaseRare = !!(o.rareDocId && (o._retry || o.status === 'Processing'));
  if(refund || releasePin || releaseRare){
    const pRef = releasePin ? db.collection('shellPins').doc(o.pinDocId) : null;
    const rRef = releaseRare ? db.collection('rareUids').doc(o.rareDocId) : null;
    const wRef = refund ? db.collection('wallets').doc(o.userPhone) : null;
    await db.runTransaction(async tx => {
      const pSnap = pRef ? await tx.get(pRef) : null;
      const rSnap = rRef ? await tx.get(rRef) : null;
      const wSnap = wRef ? await tx.get(wRef) : null;
      const stSnap = pRef ? await tx.get(pinStockRef()) : null;
      if(rRef && rSnap.exists && rSnap.data().status === 'sold'){      // rejected order -> the Rare UID is for sale again
        tx.update(rRef, { status: 'available', soldTo: firebase.firestore.FieldValue.delete(), soldAt: firebase.firestore.FieldValue.delete(), orderId: firebase.firestore.FieldValue.delete() });
      }
      if(pRef && pSnap.exists && pSnap.data().status === 'reserved' && pSnap.data().generated){
        const list = pinStockList(stSnap), it = list.find(x => x.id === pSnap.data().stockId);          // rejected generated pin -> delete it, stock +1
        if(it) it.stock = (it.stock || 0) + 1;
        tx.delete(pRef); tx.set(pinStockRef(), { value: { list } });
      } else if(pRef && pSnap.exists && pSnap.data().status === 'reserved'){
        tx.update(pRef, { status: 'available', reservedFor: firebase.firestore.FieldValue.delete(), reservedAt: firebase.firestore.FieldValue.delete(), orderId: firebase.firestore.FieldValue.delete() });
      }
      if(wRef){
        const field = walletField(o.walletType);
        tx.set(wRef, { [field]: round2((wSnap.exists ? (wSnap.data()[field] || 0) : 0) + refund) }, { merge: true });
      }
    });
    await oRef.update({ refundPending: false });
  }
  return { refunded: refund, walletType: o.walletType || null };
}


/* =====================================================================
   One-time migration: move pictures that are still embedded in the main database into the images database.
   Safe to run more than once. Returns counts.
   ===================================================================== */
async function fsMigrateImagesToImagesDb(onProgress){
  const log = onProgress || function(){};
  const out = { configs: 0, configImages: 0, orders: 0, walletRequests: 0, avatars: 0, errors: [] };
  // 1) config documents that contain pictures (games, banners, event, accounts)
  for(const key of IMAGE_CONFIG_KEYS){
    try{
      const snap = await cfgDb(key).collection('config').doc(key).get();
      if(!snap.exists) continue;
      const stats = { images: 0 };
      const v = await externalizeImages(snap.data().value, stats);
      if(stats.images){ await cfgDb(key).collection('config').doc(key).set({ value: v }); out.configs++; out.configImages += stats.images; }
      log('config ' + key + ': ' + stats.images + ' image(s)');
    } catch(e){ out.errors.push(key + ': ' + (e.message || e)); }
  }
  // 2) receipts on orders
  try{
    const snap = await colFor('orders').get();
    for(const d of snap.docs){
      const o = d.data();
      if(!o.receipt) continue;
      const proofId = await fsSaveProof(o.receipt, { kind: 'order', name: o.receiptName || '', ref: o.id || null, phone: o.userPhone || '' });
      await d.ref.update({ proofId, receipt: firebase.firestore.FieldValue.delete() });
      out.orders++;
    }
    log('orders: ' + out.orders + ' receipt(s)');
  } catch(e){ out.errors.push('orders: ' + (e.message || e)); }
  // 3) receipts on wallet recharge requests
  try{
    const snap = await db.collection('walletRequests').get();
    for(const d of snap.docs){
      const r = d.data();
      if(!r.receipt) continue;
      const proofId = await fsSaveProof(r.receipt, { kind: 'walletRequest', name: r.receiptName || '', ref: r.id || null, phone: r.phone || '' });
      await d.ref.update({ proofId, receipt: firebase.firestore.FieldValue.delete() });
      out.walletRequests++;
    }
    log('wallet requests: ' + out.walletRequests + ' receipt(s)');
  } catch(e){ out.errors.push('walletRequests: ' + (e.message || e)); }
  // 4) profile pictures
  try{
    const snap = await db.collection('users').get();
    for(const d of snap.docs){
      const u = d.data();
      if(!isDataImage(u.avatar)) continue;
      await d.ref.update({ avatar: await fsSaveImage(u.avatar) });
      out.avatars++;
    }
    log('profile pictures: ' + out.avatars);
  } catch(e){ out.errors.push('users: ' + (e.message || e)); }
  return out;
}


/* =====================================================================
   FREE FIRE PLAYER INFO / ACCOUNT VALUE — usage limit
   Every user gets INFO_LIMIT successful lookups per calendar MONTH (Sri Lanka time); the counter restarts on the 1st of every month.
   The two admin accounts below are UNLIMITED. `feature` keeps separate counters: 'info' (Player Info) and 'value' (Account Value).
   Stored in `infoLimits/<feature>_<phone>` : { count, month: 'YYYY-MM' }
   ===================================================================== */
const INFO_LIMIT = 90;
const UNLIMITED_PHONES = ['0760627795'];                              // matched on the last 9 digits (0760627795 / +94760627795 / 94760627795)
const UNLIMITED_EMAILS = ['thanujakankanamge221@gmail.com'];
const _unlimitedCache = {};
const slNow = now => new Date((now || Date.now()) + 5.5 * 3600 * 1000);                     // Sri Lanka clock as a UTC-fields Date
function infoMonthKey(now){ const d = slNow(now); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
function infoNextReset(now){ const d = slNow(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 5.5 * 3600 * 1000; }   // 1st of next month 00:00 SL time
async function isUnlimitedAccount(phone){
  if(!phone) return false;
  const last9 = String(phone).replace(/\D/g, '').slice(-9);
  if(UNLIMITED_PHONES.some(p => p.replace(/\D/g, '').slice(-9) === last9)) return true;
  if(phone in _unlimitedCache) return _unlimitedCache[phone];
  let r = false;
  try{ const u = await fsGetUser(phone); r = !!(u && u.email && UNLIMITED_EMAILS.indexOf(String(u.email).trim().toLowerCase()) >= 0); }catch(e){}
  _unlimitedCache[phone] = r;
  return r;
}
function infoLimitState(d, now){
  const month = infoMonthKey(now);
  const count = (d && d.month === month) ? (d.count || 0) : 0;                                  // a new month starts from 0
  return { count, month, remaining: Math.max(0, INFO_LIMIT - count), limit: INFO_LIMIT, resetsAt: infoNextReset(now) };
}
const UNLIMITED_STATE = { count: 0, remaining: Infinity, limit: Infinity, unlimited: true, resetsAt: 0 };
function infoLimitRef(phone, feature){ return db.collection('infoLimits').doc((feature || 'info') + '_' + phone); }
async function fsGetInfoLimit(phone, feature){
  if(await isUnlimitedAccount(phone)) return UNLIMITED_STATE;
  const snap = await infoLimitRef(phone, feature).get();
  return infoLimitState(snap.exists ? snap.data() : null, Date.now());
}
/* uses one lookup (atomic). { allowed:false, ... } when this month's limit is already reached. */
async function fsConsumeInfoLookup(phone, feature){
  if(await isUnlimitedAccount(phone)) return Object.assign({ allowed: true }, UNLIMITED_STATE);
  const ref = infoLimitRef(phone, feature);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const st = infoLimitState(snap.exists ? snap.data() : null, now);
    if(st.remaining <= 0) return Object.assign({ allowed: false }, st);
    const count = st.count + 1;
    tx.set(ref, { count, month: st.month, updatedAt: new Date(now).toISOString() });
    return Object.assign({ allowed: true }, st, { count, remaining: Math.max(0, INFO_LIMIT - count) });
  });
}


/* ---------- RESELLER ACCESS KEYS ----------
   A key costs `price` (paid from the buyer's EZ / Bank wallet), is valid for `days`, belongs to ONE customer and is never reused:
   every purchase makes a brand-new key (collection `resellerKeys`, doc id = the key). Entering the key activates reseller access
   until the key's expiry (stored on the user: resellerUntil). */
function genResellerKey(){
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rnd = n => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return 'RSK-' + rnd(4) + '-' + rnd(4) + '-' + rnd(4);
}
async function fsBuyResellerKey(phone, walletType, charge, price, days){
  for(let attempt = 0; attempt < 5; attempt++){
    const key = genResellerKey();
    const kRef = db.collection('resellerKeys').doc(key), wRef = db.collection('wallets').doc(phone);
    try{
      return await db.runTransaction(async tx => {
        const k = await tx.get(kRef), w = await tx.get(wRef);
        if(k.exists) throw dbErr('dup', 'dup');
        const field = walletField(walletType);
        const cur = w.exists ? (w.data()[field] || 0) : 0;
        if(cur < charge) throw dbErr('insufficient', 'Insufficient wallet balance');
        const now = new Date();
        const rec = { key, phone, price, charged: charge, walletType, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + days * 86400000).toISOString(), days, activated: false };
        tx.set(wRef, { [field]: round2(cur - charge) }, { merge: true });
        tx.set(kRef, rec);
        return Object.assign({}, rec, { balanceAfter: round2(cur - charge) });
      });
    }catch(e){ if(e.code !== 'dup') throw e; }
  }
  throw dbErr('dup', 'Could not generate a unique key, try again');
}
async function fsGetMyResellerKeys(phone){
  const snap = await db.collection('resellerKeys').where('phone', '==', phone).get();
  return snap.docs.map(x => x.data()).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
async function fsGetAllResellerKeys(){
  const snap = await db.collection('resellerKeys').get();
  return snap.docs.map(x => x.data()).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
/* checks the key belongs to this customer and is still valid, then switches reseller access on until the key expires */
async function fsActivateResellerKey(phone, key){
  const kRef = db.collection('resellerKeys').doc(key), uRef = db.collection('users').doc(phone);
  return db.runTransaction(async tx => {
    const k = await tx.get(kRef);
    if(!k.exists) throw dbErr('badkey', 'Invalid key');
    const x = k.data();
    if(x.phone !== phone) throw dbErr('notowner', 'This key belongs to another account');
    if(new Date(x.expiresAt).getTime() < Date.now()) throw dbErr('expired', 'Key expired');
    tx.set(uRef, { resellerUntil: x.expiresAt, resellerKey: key }, { merge: true });
    tx.update(kRef, { activated: true, activatedAt: new Date().toISOString() });
    return x.expiresAt;
  });
}


/* ---------- RARE UID SHOP ----------
   Collection `rareUids` (main DB): { uid, price, label, status: 'available' | 'sold', soldTo, soldAt, orderId, createdAt }.
   A purchase is ONE atomic transaction: the money is taken and the UID flips to "sold" for the buyer, so nobody else can ever buy it.
   If the order is rejected by the admin, the money is refunded and the UID becomes available again (see fsRejectOrderSafe). */
async function fsGetRareUids(){
  const snap = await db.collection('rareUids').get();
  return snap.docs.map(x => Object.assign({}, x.data(), { _id: x.id }));
}
async function fsAddRareUid(uid, price, label){
  uid = String(uid).replace(/\D/g, '');
  const dup = await db.collection('rareUids').where('uid', '==', uid).limit(1).get();
  if(!dup.empty) throw dbErr('dup', 'UID ' + uid + ' already listed');
  await db.collection('rareUids').add({ uid, price: Number(price), label: label || '', status: 'available', createdAt: new Date().toISOString() });
}
async function fsDeleteRareUid(docId){ await db.collection('rareUids').doc(docId).delete(); }
async function fsReleaseRareUid(docId){
  await db.collection('rareUids').doc(docId).update({ status: 'available', soldTo: firebase.firestore.FieldValue.delete(), soldAt: firebase.firestore.FieldValue.delete(), orderId: firebase.firestore.FieldValue.delete() });
}
async function fsBuyRareUid(opts){
  const rRef = db.collection('rareUids').doc(opts.docId), wRef = db.collection('wallets').doc(opts.walletKey);
  const orderRef = colFor('orders').doc();
  // STEP 1 (main DB, atomic): take the money and mark the UID sold — fails with 'taken' if somebody bought it first
  const done = await db.runTransaction(async tx => {
    const r = await tx.get(rRef), w = await tx.get(wRef);
    if(!r.exists || r.data().status !== 'available') throw dbErr('taken', 'Sold out');
    const rare = r.data();
    if(Number(rare.price) !== Number(opts.price)) throw dbErr('pricechanged', 'Price changed');
    const field = walletField(opts.walletType);
    const cur = w.exists ? (w.data()[field] || 0) : 0;
    if(cur < opts.totalCharge) throw dbErr('insufficient', 'Insufficient wallet balance');
    const after = round2(cur - opts.totalCharge);
    tx.set(wRef, { [field]: after }, { merge: true });
    tx.update(rRef, { status: 'sold', soldTo: opts.order.userPhone, soldAt: new Date().toISOString(), orderId: orderRef.id });
    return { uid: rare.uid, before: cur, after };
  });
  // STEP 2: record the order. If that fails, undo step 1.
  const order = Object.assign({}, opts.order, { uid: done.uid, rareDocId: opts.docId, balanceBefore: done.before, balanceAfter: done.after });
  let lastErr = null;
  for(let i = 0; i < 3; i++){ try{ await orderRef.set(order); lastErr = null; break; }catch(e){ lastErr = e; } }
  if(lastErr){
    try{
      await db.runTransaction(async tx => {
        const w = await tx.get(wRef); const field = walletField(opts.walletType);
        tx.set(wRef, { [field]: round2((w.exists ? (w.data()[field] || 0) : 0) + opts.totalCharge) }, { merge: true });
        tx.update(rRef, { status: 'available', soldTo: firebase.firestore.FieldValue.delete(), soldAt: firebase.firestore.FieldValue.delete(), orderId: firebase.firestore.FieldValue.delete() });
      });
    }catch(e2){ console.error('[db] could not undo rare UID purchase', e2); }
    throw lastErr;
  }
  return { order, balanceAfter: done.after };
}


/* =====================================================================
   SPIN WHEEL — 1 spin / 24h per user, prize goes straight to the Wallet.
   State lives in the user's own wallet doc (spinLast / spinCount / spinHistory) + config/spinMeta (first-users counter,
   recent winners) + config/spinConfig (admin-editable odds) — no new collections, so no new Firestore rules are needed.
   ===================================================================== */
const SPIN_GIFTS = [5, 10, 20, 50, 100, 150];
const SPIN_DEFAULT_CFG = {
  enabled: true, cooldownHours: 24,
  firstUsers: 10, firstPrize: 20,              // the first 10 users who ever spin win Rs. 20
  bigGapSpins: 30,                             // after a 100/150 win, no other 100/150 for this many spins
  prizes: [                                    // w = weight (chance), min = spins the user must already have done
    { amt: 5,   w: 38,  min: 15 },             // a prize unlocks only after the user has done this many spins
    { amt: 10,  w: 30,  min: 20 },
    { amt: 20,  w: 22,  min: 25 },
    { amt: 50,  w: 8,   min: 30 },
    { amt: 100, w: 1.5, min: 45 },             // very rare — only after a long time
    { amt: 150, w: 0.5, min: 60 }
  ]
};
function spinMergeCfg(c){
  const d = SPIN_DEFAULT_CFG, x = Object.assign({}, d, c || {});
  x.prizes = d.prizes.map(p => { const o = ((c && c.prizes) || []).find(q => Number(q.amt) === p.amt) || {}; return { amt: p.amt, w: o.w !== undefined ? Number(o.w) : p.w, min: o.min !== undefined ? Number(o.min) : p.min }; });
  return x;
}
async function fsGetSpinConfig(){ try{ return spinMergeCfg(await fsGetConfig('spinConfig', null)); }catch(e){ return spinMergeCfg(null); } }
function spinRand(){ const a = new Uint32Array(1); (self.crypto || window.crypto).getRandomValues(a); return a[0] / 4294967296; }
function spinPickPrize(cfg, count, sinceBig){
  const list = cfg.prizes.filter(p => p.w > 0 && count >= p.min && (p.amt < 100 || sinceBig >= cfg.bigGapSpins));
  if(!list.length) return Math.min.apply(null, cfg.prizes.map(p => p.amt));      // nothing unlocked yet (a new user) -> the starter gift (Rs. 5)
  const total = list.reduce((s, p) => s + p.w, 0);
  let r = spinRand() * total;
  for(const p of list){ r -= p.w; if(r < 0) return p.amt; }
  return list.length ? list[0].amt : 5;
}
/* the SERVER's clock (so changing the phone's clock doesn't give extra spins) */
async function fsServerNowMs(key){
  try{
    const ref = db.collection('wallets').doc(String(key));
    await ref.set({ spinClockAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
    const s = await ref.get({ source: 'server' });
    const t = s.data() && s.data().spinClockAt;
    if(t && t.toMillis) return t.toMillis();
  }catch(e){ console.warn('[spin] server clock unavailable', e); }
  return Date.now();
}
async function fsGetSpinState(key){
  const now = await fsServerNowMs(key);
  const w = await fsGetWalletDoc(key);
  return { now, offset: now - Date.now(), last: w.spinLast || 0, count: w.spinCount || 0, history: w.spinHistory || [], balance: round2(((w.balance || 0) + (w.bankBalance || 0))) };
}
async function fsSpinWheel(key, name){
  const cfg = await fsGetSpinConfig();
  if(!cfg.enabled) throw dbErr('disabled', 'Spin Wheel is turned off right now');
  const now = await fsServerNowMs(key);
  const wRef = db.collection('wallets').doc(String(key)), mRef = db.collection('config').doc('spinMeta');
  const cd = Math.max(1, Number(cfg.cooldownHours) || 24) * 3600000;
  return db.runTransaction(async tx => {
    const w = await tx.get(wRef), m = await tx.get(mRef);
    const x = w.exists ? w.data() : {};
    const count = x.spinCount || 0, last = x.spinLast || 0;
    if(last && now - last < cd){ const e = dbErr('cooldown', 'Next spin is not ready yet'); e.last = last; e.remainingMs = cd - (now - last); throw e; }
    const meta = (m.exists && m.data().value) || {};
    const firstCount = meta.firstCount || 0;
    const first = !count && firstCount < cfg.firstUsers;
    const bigAt = x.spinBigAt === undefined ? -9999 : x.spinBigAt;
    const amount = first ? Number(cfg.firstPrize) : spinPickPrize(cfg, count, count - bigAt);
    const cur = (x.balance || 0) + (x.bankBalance || 0), next = round2(cur + amount);
    const hist = [{ at: now, amount, first }].concat(x.spinHistory || []).slice(0, 30);
    const upd = { balance: next, bankBalance: 0, spinLast: now, spinCount: count + 1, spinHistory: hist };
    if(amount >= 100) upd.spinBigAt = count;
    tx.set(wRef, upd, { merge: true });
    const recent = [{ phone: String(key), name: name || '', amount, at: now, first }].concat(meta.recent || []).slice(0, 40);
    tx.set(mRef, { value: { firstCount: firstCount + (first ? 1 : 0), recent } }, { merge: true });
    return { amount, balance: next, first, now, count: count + 1, history: hist };
  });
}

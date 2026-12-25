// 가계부 시세 자동 업데이트
// - 환율(USD/KRW): 한국수출입은행 환율 API (실패 시 open.er-api.com)
// - 국내 ETF·주식: 금융위원회 증권상품시세정보 / 주식시세정보 (공공데이터포털, 전 영업일 종가)
// - 미국 주식: Finnhub (실패 시 Stooq)
// 가계부의 보유 종목(ledger/main/holdings)을 읽어서 필요한 종목만 가져오고,
// 결과를 ledger/settings 문서의 fx, prices에 저장합니다.
//
// 필요한 환경 변수 (GitHub 저장소 > Settings > Secrets and variables > Actions):
//   FIREBASE_SERVICE_ACCOUNT  Firebase 서비스 계정 키(JSON 전체)
//   DATA_GO_KR_KEY            공공데이터포털 인증키 (Decoding 키)
//   KOREAEXIM_KEY             한국수출입은행 환율 API 인증키
//   FINNHUB_KEY               Finnhub API 키 (미국 주식이 없으면 생략 가능)
// 실행: node scripts/update-prices.mjs   (DRY_RUN=1 이면 저장하지 않고 결과만 출력)

import https from 'node:https';
import crypto from 'node:crypto';
import admin from 'firebase-admin';

const env = process.env;
const DRY = env.DRY_RUN === '1';

// ---------- 날짜 (한국 시간) ----------
const kstNow = () => new Date(Date.now() + 9 * 3600e3);
const ymd = d => d.toISOString().slice(0, 10);              // 2026-12-24
const compact = d => ymd(d).replace(/-/g, '');               // 20261224
const daysAgo = n => new Date(kstNow().getTime() - n * 864e5);
const fmtBasDt = s => s && s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s;

// ---------- HTTP ----------
function get(url, { legacyTls = false, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const opts = { headers: { 'User-Agent': 'ledger-price-bot/1.0', Accept: '*/*' }, timeout };
    // 수출입은행 서버는 예전 TLS 방식을 써서, 이 옵션이 없으면 연결이 끊길 수 있어요.
    if (legacyTls) opts.secureOptions = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT;
    const req = https.get(url, opts, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), { legacyTls, timeout }));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
async function getJSON(url, opts) {
  const r = await get(url, opts);
  try { return JSON.parse(r.body); }
  catch { throw new Error(`JSON 아님 (HTTP ${r.status}): ${r.body.slice(0, 160).replace(/\s+/g, ' ')}`); }
}
const mask = s => String(s).replace(/(serviceKey|authkey|token)=[^&]+/gi, '$1=***');

// ---------- 환율 ----------
async function fetchFx() {
  if (env.KOREAEXIM_KEY) {
    for (let i = 0; i < 10; i++) { // 주말·공휴일·오전 11시 전에는 빈 값이라 하루씩 거슬러 올라가요
      const d = daysAgo(i);
      const url = `https://oapi.koreaexim.go.kr/site/program/financial/exchangeJSON?authkey=${encodeURIComponent(env.KOREAEXIM_KEY)}&searchdate=${compact(d)}&data=AP01`;
      try {
        const arr = await getJSON(url, { legacyTls: true });
        if (Array.isArray(arr) && arr.length) {
          const usd = arr.find(x => x.cur_unit === 'USD');
          if (usd && Number(usd.result) === 1) {
            const rate = parseFloat(String(usd.deal_bas_r).replace(/,/g, ''));
            if (rate > 0) return { rate, at: ymd(d), src: '한국수출입은행' };
          }
          if (arr[0] && Number(arr[0].result) !== 1) console.warn('수출입은행 응답 코드', arr[0].result, '(2=코드오류, 3=인증키오류, 4=일일제한)');
        }
      } catch (e) { console.warn('수출입은행 환율 실패:', mask(e.message)); break; }
    }
  } else console.warn('KOREAEXIM_KEY가 없어 대체 환율을 써요.');
  try {
    const j = await getJSON('https://open.er-api.com/v6/latest/USD');
    if (j && j.rates && j.rates.KRW) return { rate: Math.round(j.rates.KRW * 100) / 100, at: ymd(kstNow()), src: 'open.er-api.com' };
  } catch (e) { console.warn('대체 환율 실패:', e.message); }
  return null;
}

// ---------- 국내 (금융위원회, 공공데이터포털) ----------
// 공공데이터포털 API는 버전이 바뀌곤 해서, 최신 주소부터 차례로 시도해요.
const KR_ENDPOINTS = [
  'https://apis.data.go.kr/1160100/GetSecuritiesProductInfoService_V3/getETFPriceInfo_V3',
  'https://apis.data.go.kr/1160100/GetSecuritiesProductInfoService_V2/getETFPriceInfo_V2',
  'https://apis.data.go.kr/1160100/service/GetSecuritiesProductInfoService/getETFPriceInfo',
  'https://apis.data.go.kr/1160100/GetStockSecuritiesInfoService_V3/getStockPriceInfo_V3',
  'https://apis.data.go.kr/1160100/GetStockSecuritiesInfoService_V2/getStockPriceInfo_V2',
  'https://apis.data.go.kr/1160100/service/GetStockSecuritiesInfoService/getStockPriceInfo',
];
let krWorking = null; // 한 번 성공한 주소는 다음 종목에서 먼저 써요
async function fetchKR(code) {
  if (!env.DATA_GO_KR_KEY) throw new Error('DATA_GO_KR_KEY가 없어요');
  const order = krWorking ? [krWorking, ...KR_ENDPOINTS.filter(e => e !== krWorking)] : KR_ENDPOINTS;
  const errs = [];
  for (const ep of order) {
    const q = new URLSearchParams({ serviceKey: env.DATA_GO_KR_KEY, resultType: 'json', numOfRows: '30', pageNo: '1', likeSrtnCd: code, beginBasDt: compact(daysAgo(14)) });
    try {
      const j = await getJSON(`${ep}?${q}`);
      const body = j && j.response && j.response.body;
      let items = body && body.items && body.items.item;
      if (!items) { errs.push(`${ep.split('/').slice(-1)[0]}: 결과 없음`); continue; }
      if (!Array.isArray(items)) items = [items];
      items = items.filter(x => String(x.srtnCd || '').replace(/^A/, '') === code && Number(x.clpr) > 0);
      if (!items.length) { errs.push(`${ep.split('/').slice(-1)[0]}: 종목 없음`); continue; }
      items.sort((a, b) => String(b.basDt).localeCompare(String(a.basDt)));
      krWorking = ep;
      return { p: Number(items[0].clpr), at: fmtBasDt(String(items[0].basDt)), name: items[0].itmsNm };
    } catch (e) { errs.push(`${ep.split('/').slice(-1)[0]}: ${mask(e.message)}`); }
  }
  throw new Error(errs.join(' | '));
}

// ---------- 미국 ----------
async function fetchUS(sym) {
  if (env.FINNHUB_KEY) {
    try {
      const j = await getJSON(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(sym)}&token=${encodeURIComponent(env.FINNHUB_KEY)}`);
      if (j && Number(j.c) > 0) return { p: Number(j.c), at: j.t ? ymd(new Date(j.t * 1000 + 9 * 3600e3)) : ymd(kstNow()), src: 'Finnhub' };
      console.warn(`Finnhub ${sym}: 값 없음`, JSON.stringify(j).slice(0, 120));
    } catch (e) { console.warn(`Finnhub ${sym} 실패:`, mask(e.message)); }
  }
  // 대체: Stooq (키 없음)
  const r = await get(`https://stooq.com/q/l/?s=${encodeURIComponent(sym.toLowerCase())}.us&f=sd2t2ohlcv&h&e=csv`);
  const [head, row] = r.body.trim().split(/\r?\n/);
  if (head && row) {
    const h = head.split(','), v = row.split(','), c = Number(v[h.indexOf('Close')]), d = v[h.indexOf('Date')];
    if (c > 0) return { p: c, at: d, src: 'Stooq' };
  }
  throw new Error('미국 시세를 찾지 못했어요');
}

// ---------- 실행 ----------
async function main() {
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw new Error('FIREBASE_SERVICE_ACCOUNT가 없어요');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();

  const hs = await db.collection('ledger/main/holdings').get();
  const kr = new Set(), us = new Set();
  hs.forEach(d => { const h = d.data(); if (!h.ticker || !(Number(h.qty) > 0)) return; (h.market === 'US' ? us : kr).add(String(h.ticker).trim()); });
  console.log(`보유 종목: 국내 ${[...kr].join(', ') || '없음'} / 미국 ${[...us].join(', ') || '없음'}`);

  const update = {}, prices = {}, fails = [];
  const fx = await fetchFx();
  if (fx) { update.fx = { rate: fx.rate, at: fx.at }; console.log(`환율 USD/KRW ${fx.rate} (${fx.at}, ${fx.src})`); }
  else fails.push('환율');

  for (const code of kr) {
    try { const r = await fetchKR(code); prices[code] = { p: r.p, at: r.at }; console.log(`${code} ${r.name || ''} ${r.p.toLocaleString('ko-KR')}원 (${r.at})`); }
    catch (e) { fails.push(code); console.warn(`${code} 실패: ${e.message}`); }
  }
  for (const sym of us) {
    try { const r = await fetchUS(sym); prices[sym] = { p: r.p, at: r.at }; console.log(`${sym} $${r.p} (${r.at}, ${r.src})`); }
    catch (e) { fails.push(sym); console.warn(`${sym} 실패: ${e.message}`); }
  }
  if (Object.keys(prices).length) update.prices = prices;
  update.priceUpdatedAt = new Date().toISOString();

  if (!update.fx && !update.prices) throw new Error('가져온 시세가 하나도 없어요. 위 로그와 인증키를 확인해 주세요.');
  if (DRY) console.log('DRY_RUN: 저장하지 않음', JSON.stringify(update));
  else {
    await db.doc('ledger/settings').set(update, { merge: true });
    // 추이 그래프용 일별 기록 (같은 날 다시 실행하면 덮어써요)
    const hist = { at: update.priceUpdatedAt, prices: Object.fromEntries(Object.entries(prices).map(([k, v]) => [k, v.p])) };
    if (update.fx) hist.fx = update.fx.rate;
    await db.doc(`ledger/main/pricehist/${ymd(kstNow())}`).set(hist, { merge: true });
    console.log('저장 완료');
  }
  if (fails.length) { console.warn(`일부 실패: ${fails.join(', ')}`); process.exitCode = 1; }
}
main().catch(e => { console.error('오류:', e.message); process.exit(1); });

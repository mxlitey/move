import { ok, fail } from '../lib/http.js';
import { readSite, saveSite } from '../lib/kv.js';
import { verifyApiKey } from '../lib/auth.js';
import { normalizePhone } from '../lib/validate.js';

async function readBody(request) {
  try {
    const text = await request.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return null;
  }
}

function maskPhone(phone) {
  const value = String(phone || '');
  if (value.length < 7) return value;
  return value.slice(0, 3) + '****' + value.slice(-4);
}

function carView(car) {
  return {
    id: car.id,
    plate: car.plate,
    enabled: car.enabled !== false,
    phones: (Array.isArray(car.phones) ? car.phones : []).map((p) => ({
      id: p.id,
      phone: maskPhone(p.phone),
      primary: p.primary === true,
    })),
  };
}

/** 供快捷指令读取车辆与号码，拿到 carId / phone 后再调用切换接口 */
export async function handleApiSite(env, request) {
  if (!(await verifyApiKey(env, request))) return fail('UNAUTHORIZED', 'API Key 无效', 401);

  const site = await readSite(env);
  if (!site) return fail('NOT_FOUND', '站点尚未初始化', 404);

  return ok({
    site: { id: site.id, title: site.title, notice: site.notice },
    cars: (Array.isArray(site.cars) ? site.cars : []).map(carView),
  });
}

const MAX_BATCH = 20;

function parseSwitchItem(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, message: '格式错误' };
  if (typeof raw.carId !== 'string' || !raw.carId) return { ok: false, message: '缺少 carId' };

  const phoneId = typeof raw.phoneId === 'string' ? raw.phoneId.trim() : '';
  const phone = normalizePhone(raw.phone || '');
  if (!phoneId && !phone) return { ok: false, message: '请提供 phone 或 phoneId' };

  return { ok: true, value: { carId: raw.carId, phoneId, phone } };
}

/**
 * 切换某辆车的呼叫号码。
 * 单车：{carId, phone} 或 {carId, phoneId}
 * 批量：{items:[{carId, phone|phoneId}, ...]}，全部校验通过才写入
 */
export async function handleApiSetPrimaryPhone(env, request) {
  if (!(await verifyApiKey(env, request))) return fail('UNAUTHORIZED', 'API Key 无效', 401);

  const body = await readBody(request);
  if (!body) return fail('INVALID_INPUT', '请求体格式错误');

  const isBatch = Array.isArray(body.items);
  const rawItems = isBatch ? body.items : [{ carId: body.carId, phone: body.phone, phoneId: body.phoneId }];

  if (isBatch && rawItems.length === 0) return fail('INVALID_INPUT', 'items 不能为空');
  if (rawItems.length > MAX_BATCH) return fail('INVALID_INPUT', `一次最多修改 ${MAX_BATCH} 辆车`);

  const items = [];
  const seen = new Set();
  for (let i = 0; i < rawItems.length; i++) {
    const parsed = parseSwitchItem(rawItems[i]);
    if (!parsed.ok) {
      return fail('INVALID_INPUT', isBatch ? `第 ${i + 1} 项：${parsed.message}` : parsed.message);
    }
    if (seen.has(parsed.value.carId)) {
      return fail('INVALID_INPUT', `车辆 ${parsed.value.carId} 重复出现`);
    }
    seen.add(parsed.value.carId);
    items.push(parsed.value);
  }

  const site = await readSite(env);
  if (!site) return fail('NOT_FOUND', '站点尚未初始化', 404);

  const cars = Array.isArray(site.cars) ? site.cars.slice() : [];
  const results = [];
  let changed = 0;

  for (const item of items) {
    const index = cars.findIndex((c) => c.id === item.carId);
    if (index < 0) return fail('NOT_FOUND', `车辆 ${item.carId} 不存在`, 404);

    const phones = Array.isArray(cars[index].phones) ? cars[index].phones.slice() : [];
    const target = item.phoneId
      ? phones.find((p) => p.id === item.phoneId)
      : phones.find((p) => p.phone === item.phone);

    if (!target) return fail('NOT_FOUND', `车辆 ${item.carId} 没有这个号码`, 404);

    const result = { carId: cars[index].id, phoneId: target.id, phone: maskPhone(target.phone), changed: !target.primary };
    results.push(result);

    if (target.primary) continue;

    cars[index] = {
      ...cars[index],
      phones: phones.map((p) => ({ ...p, primary: p.id === target.id })),
    };
    changed++;
  }

  if (!changed) return ok(isBatch ? { changed, results } : results[0]);

  const written = await saveSite(env, { ...site, cars }, site.rev);
  if (!written.ok) return fail('REV_CONFLICT', '数据已被其他操作修改，请重试', 409);

  return ok(isBatch ? { changed, results } : results[0]);
}

import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto'

import type { ShareManifest } from '../shared/share-v2'
import { sha } from './incremental-files'
import { validWorkshopId } from './mod-download-workshop'
import { assertSharedServerSettings, serverLoadout } from './server-config'
import { canonicalizeShareValue, SHARE_PACKAGE_MAX_BYTES } from './share-package-format'

const FORMAT = 'pz-vault-share'
const SCHEMA = 2
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const BUILD_ID = /^\d{1,20}$/
export const SHARE_FINGERPRINT = /^[0-9A-F]{64}$/
const version = /^\d{1,4}(?:\.\d{1,4}){0,2}$/

export const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((entry, i) => entry === b[i])

function ensure(test: unknown, label: string): asserts test {
  if (!test) throw new Error('共享包 v2 ' + label + '。')
}

function fields(value: unknown, keys: string[], label: string) {
  ensure(value && typeof value === 'object' && !Array.isArray(value)
    && sameList(Object.keys(value).sort(), keys.sort()), label + '字段无效')
}

function matches(value: unknown, rule: RegExp) {
  return typeof value === 'string' && rule.test(value)
}

function list(values: string[], label: string, kind: 'map' | 'mod' | 'workshop') {
  ensure(Array.isArray(values) && values.length <= 5000 && new Set(values).size === values.length, label + '重复或超过数量限制')
  for (const item of values) {
    ensure(typeof item === 'string' && item.length > 0 && item.length <= 512 && item === item.trim()
      && !/[\\/:;={}\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(item) && item !== '.' && item !== '..'
      && (kind !== 'mod' || !item.includes(',')) && (kind !== 'workshop' || validWorkshopId(item)), label + '无效')
  }
}

/** Only portable identifiers, hashes and explicitly shareable settings belong in the signed body. */
export function validateManifest(value: unknown): ShareManifest {
  fields(value, ['appId', 'packageId', 'createdAt', 'game', 'profile', 'mods', 'maps', 'settings'], '清单')
  const manifest = value as ShareManifest
  const { appId, packageId, createdAt, game, profile, mods, maps, settings } = manifest
  ensure(appId === '108600' && matches(packageId, UUID), '游戏或包 ID 无效')
  ensure(typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))
    && new Date(createdAt).toISOString() === createdAt, '时间无效')
  fields(game, ['version', 'buildId', 'revision', 'jarSha256'], '游戏')
  ensure(matches(game.version, version) && matches(game.buildId, BUILD_ID)
    && (game.revision === null || matches(game.revision, /^[a-f0-9]{7,40}$/i))
    && matches(game.jarSha256, SHARE_FINGERPRINT), '游戏版本、Build 或二进制指纹无效')
  fields(profile, ['kind', 'modIds', 'workshopIds'], '档案')
  ensure(profile.kind === 'server' || profile.kind === 'save', '档案类型无效')
  list(profile.modIds, 'MOD 清单', 'mod')
  list(profile.workshopIds, '工坊清单', 'workshop')
  list(maps, '地图清单', 'map')
  ensure(Array.isArray(mods) && mods.length === profile.modIds.length, '缺少 MOD 指纹')
  const projects = new Set(profile.workshopIds)
  for (const [index, mod] of mods.entries()) {
    fields(mod, ['modId', 'workshopId', 'selectedVersion', 'sha256'], 'MOD')
    ensure(mod.modId === profile.modIds[index] && (mod.workshopId === null || projects.has(mod.workshopId))
      && (mod.selectedVersion === null || matches(mod.selectedVersion, version))
      && matches(mod.sha256, SHARE_FINGERPRINT), 'MOD 顺序、工坊来源、版本层或指纹无效')
  }
  if (settings !== null) {
    fields(settings, ['ini', 'sandbox'], '服务器')
    assertSharedServerSettings(settings)
    const order = serverLoadout(settings)
    ensure(maps.length && ['Mods', 'WorkshopItems', 'Map'].every(key => Object.hasOwn(settings.ini, key))
      && sameList(order.modIds, profile.modIds) && sameList(order.workshopIds, profile.workshopIds)
      && sameList(order.maps, maps), '服务器和档案中的 MOD、工坊或地图顺序不一致')
  } else {
    ensure(maps.length === 0, '缺少地图对应的服务器配置')
  }
  return manifest
}

function publicDer(key: KeyObject) {
  ensure(key.asymmetricKeyType === 'ed25519', '签名密钥类型不支持')
  return key.export({ type: 'spki', format: 'der' })
}

export function publicFingerprint(privateKey: KeyObject) {
  return sha(publicDer(createPublicKey(privateKey)))
}

function body(manifest: ShareManifest) {
  return { format: FORMAT, schemaVersion: SCHEMA, manifest }
}

export function signPackage(manifest: ShareManifest, privateKey: KeyObject): Buffer {
  const unsigned = body(validateManifest(manifest))
  const bytes = Buffer.from(canonicalizeShareValue(unsigned))
  const signed = {
    ...unsigned,
    integrity: { algorithm: 'SHA-256', digest: sha(bytes) },
    signature: {
      algorithm: 'Ed25519',
      publicKey: publicDer(createPublicKey(privateKey)).toString('base64'),
      value: sign(null, bytes, privateKey).toString('base64')
    }
  }
  const result = Buffer.from(canonicalizeShareValue(signed) + '\n')
  ensure(result.length <= SHARE_PACKAGE_MAX_BYTES, '超过大小限制')
  return result
}

function decode(value: unknown, size: number): Buffer {
  ensure(typeof value === 'string' && value.length <= 128, '签名编码无效')
  const bytes = Buffer.from(value, 'base64')
  ensure(bytes.length === size && bytes.toString('base64') === value, '签名编码无效')
  return bytes
}

/** Verification identifies a key only. The trust decision is made from local state by the service. */
export function verifyPackage(raw: Buffer): { manifest: ShareManifest; fingerprint: string } {
  ensure(raw.length > 0 && raw.length <= SHARE_PACKAGE_MAX_BYTES, '大小无效')
  let envelope
  try {
    envelope = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('无法解析共享包 v2。')
  }
  if (envelope?.schemaVersion === 1) throw new Error('请从 v1 共享包入口检查此文件。')
  fields(envelope, ['format', 'schemaVersion', 'manifest', 'integrity', 'signature'], '封装')
  const { format, schemaVersion, integrity, signature } = envelope
  ensure(format === FORMAT && schemaVersion === SCHEMA, '格式无效')
  fields(integrity, ['algorithm', 'digest'], '摘要')
  fields(signature, ['algorithm', 'publicKey', 'value'], '签名')
  ensure(integrity.algorithm === 'SHA-256' && signature.algorithm === 'Ed25519', '签名算法不支持')
  ensure(matches(integrity.digest, SHARE_FINGERPRINT), '摘要无效')
  const der = decode(signature.publicKey, 44)
  const sig = decode(signature.value, 64)
  const manifest = validateManifest(envelope.manifest)
  // Require the exact wire format to reject duplicate keys, invalid UTF-8 and unsigned trailing content.
  ensure(Buffer.from(canonicalizeShareValue(envelope) + '\n').equals(raw), '编码无效或文件已修改')
  const bytes = Buffer.from(canonicalizeShareValue(body(manifest)))
  ensure(sha(bytes) === integrity.digest, '摘要不匹配')
  let key: KeyObject
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new Error('共享包 v2 公钥无效。')
  }
  ensure(publicDer(key).equals(der) && verify(null, bytes, key, sig), '签名校验失败')
  return { manifest, fingerprint: sha(der) }
}

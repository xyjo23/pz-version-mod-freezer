import { createPrivateKey, generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { ShareManifest, ShareReview } from '../shared/share-v2'
import type { ModProfile } from '../shared/types'
import { assertSegment, checkedDirectory, inspectPath, sha } from './incremental-files'
import { digestModProfile, MOD_PROFILE_ID, validateModProfile } from './mod-profile-format'
import { canonicalizeShareValue, SHARE_PACKAGE_MAX_BYTES } from './share-package-format'
import { publicFingerprint, SHARE_FINGERPRINT } from './share-v2-format'

export type KeyStorage = {
  base: string
  protect(value: string): Buffer
  unprotect(data: Buffer): string
}

async function readBounded(file: string, limit: number): Promise<Buffer | null> {
  const dir = path.dirname(file)
  if (!await checkedDirectory(dir, true)) return null
  const stat = await inspectPath(file)
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(limit)) {
    throw new Error('共享文件过大、为空或不是独立的普通文件。')
  }
  const handle = await fs.open(file, 'r')
  try {
    const data = Buffer.alloc(Number(stat.size))
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw new Error('读取时文件已变化。')
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (stat.ino !== after.ino || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs
      || after.nlink !== 1n) throw new Error('读取时文件已变化。')
    return data
  } finally {
    await handle.close()
  }
}

async function writeNew(file: string, data: Buffer | string, createDir = true) {
  const dir = path.dirname(file)
  if (createDir && !await checkedDirectory(dir, true)) await fs.mkdir(dir, { recursive: true })
  await checkedDirectory(dir)
  const handle = await fs.open(file, 'wx', 0o600)
  let complete = false
  try {
    await handle.writeFile(data)
    await handle.sync()
    complete = true
  } finally {
    await handle.close()
    if (!complete) await fs.unlink(file).catch(() => {})
  }
}

function checkName(file: string) {
  if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.pzshare') throw new Error('请指定 .pzshare 文件。')
  assertSegment(path.basename(file))
}

export async function readPackage(file: string) {
  checkName(file)
  const raw = await readBounded(file, SHARE_PACKAGE_MAX_BYTES)
  if (!raw) throw new Error('找不到共享包文件。')
  return raw
}

export async function writePackage(file: string, bytes: Buffer, privateRoots: string[]) {
  checkName(file)
  const absolute = path.resolve(file)
  if (privateRoots.some(root => absolute.toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep))
    || /(?:^|[\\/])(?:Saves|workshop|steamapps|Zomboid|mods)[\\/]/i.test(absolute)) {
    throw new Error('请将共享包另存到游戏、存档、工坊与启动器数据目录之外。')
  }
  if (await inspectPath(file)) throw new Error('目标文件已存在，请另选新文件名。')
  await writeNew(file, bytes, false)
}

export function createShareStorage(options: KeyStorage) {
  const root = path.join(options.base, 'share-v2')
  const keyPath = path.join(root, 'signing-key.dat')
  const profiles = path.join(options.base, 'mod-profiles')
  function trustPath(fingerprint: string) {
    if (typeof fingerprint !== 'string' || !SHARE_FINGERPRINT.test(fingerprint)) throw new Error('签名公钥指纹无效。')
    return path.join(root, 'trusted', fingerprint + '.txt')
  }

  async function signingKey(): Promise<KeyObject | null> {
    const bytes = await readBounded(keyPath, 64 * 1024)
    if (!bytes) return null
    try {
      const key = createPrivateKey({ key: Buffer.from(options.unprotect(bytes), 'base64'), format: 'der', type: 'pkcs8' })
      if (key.asymmetricKeyType !== 'ed25519') throw new Error()
      return key
    } catch {
      throw new Error('无法解锁本机共享签名密钥，已保留原文件。')
    }
  }

  return {
    async prepareKey() {
      return (await signingKey()) ?? generateKeyPairSync('ed25519').privateKey
    },
    async persistKey(key: KeyObject) {
      const existing = await signingKey()
      if (existing) {
        if (publicFingerprint(existing) !== publicFingerprint(key)) throw new Error('签名密钥已更换，请重新预览。')
        return
      }
      let encrypted: Buffer
      try {
        encrypted = options.protect(key.export({ type: 'pkcs8', format: 'der' }).toString('base64'))
        if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new Error()
      } catch {
        throw new Error('本机密钥保护不可用，无法签名导出。')
      }
      await writeNew(keyPath, encrypted)
    },
    async signer(fingerprint: string): Promise<ShareReview['signer']> {
      const own = await signingKey()
      if (own && publicFingerprint(own) === fingerprint) return 'self'
      const record = await readBounded(trustPath(fingerprint), 128)
      return record?.toString('utf8') === fingerprint ? 'trusted' : 'unknown'
    },
    async trust(fingerprint: string) {
      await writeNew(trustPath(fingerprint), fingerprint)
    },
    async forget(fingerprint: string) {
      const file = trustPath(fingerprint)
      const record = await readBounded(file, 128)
      if (record?.toString('utf8') !== fingerprint) throw new Error('找不到对应的信任记录。')
      await fs.unlink(file)
    },
    async profile(id: string): Promise<ModProfile> {
      if (typeof id !== 'string' || id.length > 80 || !MOD_PROFILE_ID.test(id)) throw new Error('档案 ID 无效。')
      const bytes = await readBounded(path.join(profiles, id + '.json'), SHARE_PACKAGE_MAX_BYTES)
      if (!bytes) throw new Error('找不到所选 MOD 配置档案。')
      const profile = validateModProfile(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')))
      if (profile.id !== id) throw new Error('所选 MOD 档案与文件 ID 不符。')
      return profile
    },
    async insertProfile(manifest: ShareManifest) {
      const name = '共享配置 ' + manifest.packageId.slice(0, 8)
      const now = new Date().toISOString()
      const profile: Omit<ModProfile, 'profileDigest'> = {
        format: 'pz-vault-mod-profile', schemaVersion: 1, id: randomUUID(), name, createdAt: now, updatedAt: now,
        game: { ...manifest.game, source: 'Frozen', sourceLabel: '离线共享包 v2' },
        binding: { kind: manifest.profile.kind, name, sourcePath: null },
        loadout: { modIds: manifest.profile.modIds, workshopIds: manifest.profile.workshopIds },
        // The package describes selected MODs only, never the sender's entire local catalog.
        catalog: { digest: sha(canonicalizeShareValue(manifest.mods)), completeness: 'partial' },
        digestAlgorithm: 'SHA-256'
      }
      const validated = validateModProfile({ ...profile, profileDigest: digestModProfile(profile) })
      await writeNew(path.join(profiles, profile.id + '.json'), JSON.stringify(validated, null, 2) + '\n')
      return name
    }
  }
}

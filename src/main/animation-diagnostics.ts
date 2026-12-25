import type { CompatibilityIssue } from '../shared/types'
import type { MapLogScope } from './map-log-sources'
import { safeSessionModId } from './session-mod-id'

// Only known B42 node names can be compared. Never persist GLB data, arbitrary
// console text, or paths from either source. A channel target is stronger
// evidence than a node declaration, but still does not identify a failing clip.
const groups = [
  ['手指、脚趾末端', ['L', 'R'].flatMap(side => ['Finger0', 'Finger1', 'Toe0']
    .flatMap(part => ['', '_end'].map(end => 'Bip01_' + side + '_' + part + 'Nub' + end)))],
  ['头部、背包和衣物末端', ['Head', 'BackPack', 'DressBack', 'DressFront']
    .flatMap(part => ['', '_end'].map(end => 'Bip01_' + part + 'Nub' + end))],
  ['道具挂点', ['Bip01_Prop1_end', 'Bip01_Prop2_end']],
  ['辅助节点', ['HLPR-ChestTransform', 'HLPR=RemapSpace']],
  ['根节点', ['Bip01_Root']],
  ['身体节点', ['Body']],
  ['猫模型节点', ['Cat_Body', 'Cat_Rig']]
] as const
const known = new Set<string>(groups.flatMap(([, names]) => [...names]))
const animationFile = /^media[\\/]anims(?:_x)?[\\/].+\.glb$/i

// Read only the first catalogue buffer. Skip partial headers rather than
// opening animation files again, decoding binary payloads or following URIs.
const readTargets = (header: Buffer, size: bigint) => {
  if (header.length < 20 || header.readUInt32LE(0) !== 0x46546c67 || header.readUInt32LE(4) !== 2 ||
    BigInt(header.readUInt32LE(8)) !== size || header.readUInt32LE(16) !== 0x4e4f534a) return
  const bytes = header.readUInt32LE(12)
  if (bytes % 4 || 20 + bytes > header.length) return
  const file = JSON.parse(header.toString('utf8', 20, 20 + bytes))
  if (file?.asset?.version !== '2.0' || !Array.isArray(file.nodes) || !Array.isArray(file.animations)) return
  const result = new Set<string>()
  for (const animation of file.animations) {
    if (!Array.isArray(animation?.channels)) return
    for (const channel of animation.channels) {
      const index = channel?.target?.node
      if (!Number.isSafeInteger(index) || index < 0 || index >= file.nodes.length) continue
      const name = file.nodes[index]?.name
      if (known.has(name)) result.add(name)
    }
  }
  return result
}

export class AnimationIndex {
  private remaining = 64 * 1024 * 1024
  private readonly entries = new Map<string, Set<string>>()

  // The returned function is called only after the whole file was hashed
  // and its identity rechecked. The buffer itself is immediately reusable.
  inspect(relativePath: string, header: Buffer, size: bigint) {
    if (!animationFile.test(relativePath) || header.length < 20 || this.entries.size >= 4096) return
    const length = header.readUInt32LE(12)
    if (length > this.remaining || length + 20 > header.length) return
    this.remaining -= length
    try {
      const targets = readTargets(header, size)
      if (targets) return (digest: string) => { this.entries.set(digest, targets) }
    } catch { /* Optional asset metadata must not affect catalogue integrity. */ }
  }

  lookup(digest?: string) { return digest ? this.entries.get(digest) : undefined }
}

export class BoneMessages {
  private total = 0
  private readonly counts = new Map<string, number>()

  record(message: string) {
    const match = /^Could not find bone index for node name: "([^"\r\n]{1,160})"$/.exec(message)
    if (!match) return
    this.total++
    const name = match[1]
    if (known.has(name)) this.counts.set(name, (this.counts.get(name) ?? 0) + 1)
  }

  report(scope: MapLogScope, source: string): CompatibilityIssue | undefined {
    if (!this.total || !scope.animations) return
    const order = new Map(scope.context?.modIds.map((id, index) => [id, index + 1]))
    const byMod = new Map<string, Set<string>[]>()
    let skipped = 0
    let checked = 0
    for (const { active, modId, content } of scope.mods) {
      if (!active || !modId || !order.has(modId) || !safeSessionModId(modId)) continue
      for (const file of content.files) {
        if (!animationFile.test(file.relativePath)) continue
        const targets = scope.animations.lookup(file.sha256)
        if (!targets) { skipped++; continue }
        checked++
        const list = byMod.get(modId) ?? []
        list.push(targets)
        byMod.set(modId, list)
      }
    }
    const evidence: string[] = []
    let unmatched = this.total
    const mods = [...byMod].sort(([a], [b]) => order.get(a)! - order.get(b)!)
    for (const [label, names] of groups) {
      const observed = names.filter(name => this.counts.has(name))
      if (!observed.length) continue
      const lines = observed.reduce((sum, name) => sum + this.counts.get(name)!, 0)
      unmatched -= lines
      const matches = mods.flatMap(([id, files]) => {
        const count = files.filter(targets => observed.some(name => targets.has(name))).length
        return count ? ['#' + order.get(id) + ' ' + id + '（' + count + ' 份）'] : []
      })
      evidence.push(label + ' · ' + observed.length + ' 种 / ' + lines + ' 行 · 例 ' + observed[0] + ' · ' +
        (matches.slice(0, 4).join('、') || '未匹配已解析的动画通道') + (matches.length > 4 ? ' 等 ' + matches.length + ' 项' : ''))
    }
    if (unmatched) evidence.push('其他节点 ' + unmatched + ' 行，未用于归因。')
    return {
      id: 'animation-log-targets', rule: 'ANIMATION-LOG-TARGETS', category: 'files',
      severity: 'unknown', confidence: 'unverified', appliesToScope: false, modIds: [],
      title: '骨骼索引提示与动画通道候选',
      summary: source + '。本轮载入结束前共 ' + this.total + ' 行缺失骨骼索引，识别 ' + this.counts.size +
        ' 种节点名。核对 ' + checked + ' 份 GLB 动画，另有 ' + skipped + ' 份未解析。',
      impact: '通道使用了同名节点，无法证明实际播放了哪个动画或哪个 MOD 有问题。未检查原版、FBX 和 X 文件。多个 MOD 可使用同名节点。',
      action: '在副本中先复现外观、装备或动作异常，再按组核对候选和依赖。# 为清单顺序，括号内为同组至少一个节点匹配的文件数。请勿按日志行数删改 MOD。',
      evidence
    }
  }
}

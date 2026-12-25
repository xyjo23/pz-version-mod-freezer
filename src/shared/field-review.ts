import type { GameSession } from './game-session'

export type FieldStep = { key: string; group: 'map' | 'motion'; title: string; place: string; check: string }
export type FieldNote = { key: string; result: 'ok' | 'issue' | 'unavailable'; note: string; session: string; at: string }
export type FieldShot = {
  session: string; at: string; binding: string
  files: { name: string; sha256: string; bytes: number }[]
}
export type FieldSetting = {
  id: string; option: string; before: string; initialSession: string
  after?: string; reloadSession?: string
}
export type FieldBook = { notes: FieldNote[]; shots: FieldShot[]; settings: FieldSetting[] }
export type FieldReport = FieldBook & { revision: string; latest: boolean }
export type FieldCommand = { action: 'read' } | ({ revision: string } & (
  { action: 'note'; key: string; result: FieldNote['result'] | 'clear'; note: string } |
  { action: 'capture' } |
  { action: 'setting'; id: string; option: string; value: string; stage: 'initial' | 'reload' }
))
export type FieldReviewApi = (sessionId: string, command: FieldCommand) => Promise<FieldReport>

export const canReview = (session: GameSession) => session.source === 'Frozen' && session.context === 'save' &&
  /^42\.23(?:\.\d+)?$/.test(session.version) && !!session.buildId && !!session.modIds.length &&
  session.status === 'normal' && !!session.loads?.some(load => load.entered && load.target === 'matched' &&
    load.order === 'matched' && load.mods === session.modIds.length)

// The six locations below are reproducer suggestions from QA_035_PREVIEW.
// Only 29_42 and the basement have an exact room coordinate in the log.
// Other coordinates are 256-tile B42 cell bounds, never spawn suggestions.
export function fieldSteps(modIds: readonly string[]): FieldStep[] {
  const ids = new Set(modIds)
  const steps: FieldStep[] = []
  const map = (key: string, title: string, place: string, check: string) =>
    steps.push({ key, group: 'map', title, place, check })
  if (ids.has('42Grapeseed')) map('room', '29_42 · 42Grapeseed', '房间坐标 (7470, 10815, 0)',
    '从门外步行进入，再沿墙绕出。检查通行、室内判定和重载后的探索状态。')
  if (ids.has('42Grapeseed') && ids.has('Constown42')) {
    map('edge', '24_42 与 24_43 · 42Grapeseed / Constown42', '推算交界 X 6144–6399，Y 11007–11008',
      '沿可通行道路跨过南北分界再折返。检查入口、墙体和碰撞是否连续。')
  }
  if (ids.has('Chinatown B42 version') && ids.has('Chinatown Expansion B42 version')) {
    map('town', '43_34 · Chinatown 与扩展', '推算范围 X 11008–11263，Y 8704–8959',
      '核对原图与扩展顺序，走访街角、建筑入口和楼梯。重载后沿原路再走一次。')
  }
  map('reference', '25_33 · 房间引用', '推算范围 X 6400–6655，Y 8448–8703',
    '样本未匹配同格 MOD。记录走访的建筑坐标，核查重载后的室内判定和探索状态。')
  map('basement', '地下室合并', '日志坐标 (10707, 9484, 0)', '核查附近入口、下楼和返回地面。无入口时记录实际情况。')
  const motion = (key: string, title: string, place: string, check: string) =>
    steps.push({ key, group: 'motion', title, place, check })
  if (ids.has('Horse')) {
    motion('ride', 'Horse · 骑乘切换', '手指、脚趾和根节点', '从静止切换到上马、转向、移动、下马。核查手脚位置和角色朝向。')
    motion('gear', 'Horse · 衣物与装备', '头部、背包、衣物和道具挂点', '分别空手、背包并持物骑乘。核查装备是否消失、漂移或持续穿模。')
  }
  if (ids.has('Crossed')) motion('crossed', 'Crossed · 感染者', '辅助节点和道具挂点',
    '观察可辨认的感染者转身、追逐和攻击，记录异常出现的动作和装备。')
  if (ids.has('PZTheMutants')) motion('mutant', 'PZTheMutants · 特殊感染者', '辅助节点和根节点',
    '观察特殊感染者从静止进入移动和攻击。记录模型、姿态及异常能否再次出现。')
  motion('other', '身体与猫模型', 'Body / Cat_Rig / Cat_Body · 来源未确认',
    '有对应模型时观察静止、移动和转身。遇不到相关对象时请标记未能验证。')
  return steps
}

export function compareShots(a: FieldShot, b: FieldShot) {
  if (a.binding !== b.binding || a.session === b.session || a.at >= b.at) return null
  const before = new Map(a.files.map(file => [file.name, file.sha256]))
  const after = new Map(b.files.map(file => [file.name, file.sha256]))
  return [...new Set([...before.keys(), ...after.keys()])].map(name => ({
    name, change: !before.has(name) ? '新增' : !after.has(name) ? '缺少' :
      before.get(name) === after.get(name) ? '相同' : '已变更'
  }))
}

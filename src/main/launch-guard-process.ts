import { isSessionRunning } from './game-session'
import { listProcessIds } from './launch-monitor'

export const isGameRunning = async (processes: typeof listProcessIds = listProcessIds): Promise<boolean> => {
  if (isSessionRunning()) return true
  const names = ['ProjectZomboid64.exe', 'ProjectZomboid32.exe', 'ProjectZomboid.exe', 'ProjectZomboidServer.exe']
  return (await Promise.all(names.map(name => processes(name)))).some(pids => pids.length > 0)
}

export const assertGameIdle = async (processes?: typeof listProcessIds): Promise<void> => {
  if (await isGameRunning(processes)) throw new Error('游戏正在运行，已停止本次操作。请退出游戏后重新检查。')
}

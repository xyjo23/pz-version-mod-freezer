# Project Zomboid Vault 0.49.0

这次更新让你更容易回答三个问题：退出游戏后，刚玩的世界有没有备份？换电脑时，怎样只带走一个世界？上次迁移或安装中断后，应该从哪里继续？

## Windows x64 下载

| 文件 | 适用情况 |
| --- | --- |
| [Setup 安装版](https://github.com/xyjo23/pz-version-mod-freezer/releases/download/v0.49.0/PZ-Vault-Setup-0.49.0-x64.exe) | 固定在这台电脑使用，按安装向导升级 |
| [Portable 便携版](https://github.com/xyjo23/pz-version-mod-freezer/releases/download/v0.49.0/PZ-Vault-Portable-0.49.0-x64.exe) | 免安装，退出旧启动器后运行新文件 |
| [SHA-256 校验清单](https://github.com/xyjo23/pz-version-mod-freezer/releases/download/v0.49.0/PZ-Vault-0.49.0-SHA256.txt) | 在 PowerShell 用 `Get-FileHash` 比对下载结果 |

两种程序任选一种，均未进行代码签名。升级前请先备份重要世界并退出游戏。GitHub 自动生成的 Source code 仅供开发。使用启动器仍需自行安装 Steam 版游戏。

## 升级后先看这三处

1. **设置 → 存档保护**。退出自动备份默认关闭。开启后，请保持启动器运行。每世界默认保留 5 份，可选 1–30 份。正常退出后到控制台查看覆盖情况。若首次建档未取得唯一路径或游戏崩溃，请手动备份。轮换会永久移除符合条件的旧自动件，手动备份独立保留。
2. **维护工具 → 存档中心**。单世界 ZIP 可预览并回导为新副本，不安装 MOD。遇到 B42 字典辅助文件时会列出跳过项，原始日志请留在完整包里。同名世界换过目录后，旧备份只能恢复为副本。
3. **维护工具 → 中断恢复与空间**。查看当前库的中断线索，按提示核对受管 MOD、ZombieBuddy 和薄版维护记录。可统计备份占用、调整低空间提醒，或把核验通过的旧备份移入回收站。缺少可信凭据时请保留现场。

## 其他改进

- 切库后旧迁移确认立即失效，执行前重新核对目录与空间。并发刷新会等待登记完成。
- Ctrl+K 可直达维护子页。版本列表支持搜索、筛选和分页。改进暗色雷达和大型 MOD 清单的排序、筛选响应。
- 工坊可取消慢网络重试。安装前可发现同包循环依赖。Nexus 个人授权支持重新核对和中途取消，官方应用登录暂未开放。
- 启动检查在单轮复用工作线程。会话诊断支持预览并本地另存脱敏摘要。

## 验证范围

稳定版自动化 621 项中 620 项通过，0 项失败，1 项因 Windows 符号链接权限跳过。安装版和便携版均已解包核对程序内容、许可证与校验值，离线更新交接验证通过，未执行覆盖安装。开发阶段使用隔离的 42.23.0 游戏副本完成了三轮真实进场、保存及退出备份验证。

[首次使用与功能索引](https://github.com/xyjo23/pz-version-mod-freezer/blob/v0.49.0/README.md) · [详细指南](https://github.com/xyjo23/pz-version-mod-freezer/blob/v0.49.0/GUIDE.md) · [开发阶段回归记录](https://github.com/xyjo23/pz-version-mod-freezer/blob/v0.49.0/docs/qa/QA_049_REMEDIATION.md)

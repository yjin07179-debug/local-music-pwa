# 阿诺音乐数据流（V1.2.0）

## 数据流向一览
| 数据 | 来源 | 存储 | 外发 |
|---|---|---|---|
| 音频文件 | 用户导入/视频提取/链接/完整版下载 | IndexedDB `tracks.blob` | 否 |
| 歌名/歌手/时长 | 文件名、识别结果 | IndexedDB | 仅歌名发往 iTunes/LRCLIB/Archive 查询 |
| 封面 | iTunes 返回 URL | IndexedDB `artwork`（URL） | 浏览器加载图片 |
| 歌词 | LRCLIB | IndexedDB `lyrics` 缓存 | 查询时发送歌名 |
| 歌单 | 用户创建 | localStorage `playlists:<账号>`（歌曲 ID 引用） | 否 |
| 账号/密码哈希 | 用户输入 | localStorage `users`（加盐 SHA-256） | 否 |
| 备份文件 | 用户导出 | 用户设备文件 | 否（用户自行保管） |
| 恢复暂存 | 备份导入 | IndexedDB `staging`，提交后清空 | 否 |

## 网络请求清单（代码审计）
- `itunes.apple.com/search`：封面/曲目匹配，参数为歌名。
- `lrclib.net/api/search`：歌词匹配，参数为歌名。
- `archive.org/advancedsearch.php`、`archive.org/metadata/*`、`archive.org/download/*`：完整版查找与下载。
- 用户粘贴的抖音链接：直接请求该 URL 提取音频，失败如实提示。
- 同源静态资源：index.html、icon.svg、manifest、lame.min.js（Service Worker 缓存）。
- 无分析/广告/追踪域名。

## 恢复事务
校验（CRC/大小/SHA-256）→ 写入 `staging` → 暂存复验 → 单事务提交（tracks + 清 staging + meta 提交标记）→ 写歌单 → 清日志。中断恢复：暂存阶段回滚；提交标记存在则前滚歌单；无标记则回滚。原有数据在提交前不受影响。

## 删除
单曲删除移除 IndexedDB 记录；删除账号移除该账号全部 tracks、歌单、users 条目与登录状态。

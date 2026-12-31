/** 账号登录器单独放 GitHub Release 资产，下载直链最新版，
 * 服务器不缓存不转发；以后更新只发 Release，不改代码。 */
import { REPO } from "./updater.js";

export const LOGIN_EXE_NAME = "Muse账号登录器.exe";
export const LOGIN_DOWNLOAD_URL =
  `https://github.com/${REPO}/releases/latest/download/muse-account-login.exe`;

// What "show this file where the OS lists files" is called on a button or in
// a menu: Finder on macOS, File Explorer otherwise (tex64-internal #135). The
// platform is told the way the Save shortcut tells it (save-status-ui.ts).

import { uiText } from "./i18n.js";

export const revealInFileManagerLabel = (platform: string = navigator.platform) =>
  /Mac|iPhone|iPad/.test(platform)
    ? uiText("Show in Finder", "Finderで表示")
    : uiText("Show in File Explorer", "エクスプローラーで表示");

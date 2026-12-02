# 同梱 Poppler（macOS・Windows）

リアルタイムプレビューの常駐エンジン（TDOM）は、組版したページを `pdftocairo -svg` で SVG にします。macOS 版と Windows 版はこのための Poppler をアプリに同梱しています。利用者が用意するのは TeX Live の `lualatex` だけです。Homebrew の poppler や、TeX Live for Windows が持つ同名の xpdf のツールは使いません。Linux 版は PATH にある Poppler を使います。

## 入手と配置

`npm run poppler:fetch` を実行すると、`scripts/fetch-poppler-runtime.cjs` がこのコンピュータの OS とアーキテクチャの分を取得します。`-- --arch arm64|x64` で同じ OS の別アーキテクチャ、`-- --mac` で macOS の両アーキテクチャ、`-- --target win32-x64` のように対象を直接指定することもできます。実行できない対象（macOS で取得した Windows 版など）は構成だけを確認します。

取得するパッケージは `scripts/poppler-runtime-manifest.json` に対象ごと（`darwin-arm64`・`darwin-x64`・`win32-x64`）に固定してあり、SHA-256 を照合します。Poppler 26.11.0 と依存ライブラリで、macOS は各 36 個、Windows は 30 個です。`.conda` の展開には OS 標準の `tar`（bsdtar。macOS は `/usr/bin/tar`、Windows は `System32\tar.exe`）と Node の zlib（zstd）だけを使います。

取得したパッケージから `pdftocairo`・`pdftotext`・`pdfinfo` と、それらの依存を辿って届くライブラリだけを `Resources/poppler/<platform>-<arch>/` に置きます。ファイルは conda-forge のものを書き換えずにコピーします。

- `bin/`：3 つの実行ファイル。Windows では依存 DLL も同じフォルダに置く（Windows は実行ファイルと同じフォルダから DLL を読むため）
- `lib/`（macOS のみ）：依存 dylib（install name のファイル名で通常ファイルとして置く。シンボリックリンクは置かない）。実行ファイルの rpath は `@loader_path/../lib/`、dylib の依存はすべて `@rpath` なので、置き場所を選びません
- `etc/fonts/fonts.conf`：OS ごとの設定のコピー。macOS は `scripts/poppler-fonts.darwin.conf`（macOS のフォントフォルダとダウンロード型フォント `com_apple_MobileAsset_Font6`〜`Font8` を読み、キャッシュは `~/Library/Caches/TeX64/fontconfig`）、Windows は `scripts/poppler-fonts.win32.conf`（Windows と利用者のフォントフォルダを読み、キャッシュは fontconfig の利用者ごとの既定の場所）
- `etc/fonts/conf.d/`：同梱 fontconfig の標準ルール
- `legal/<パッケージ>/`：各パッケージのライセンス文書と `package.json`（版・SHA-256・ライセンス）。(L)GPL のパッケージは conda-forge のレシピ（ビルドスクリプトとパッチ）も置く
- `tex64-runtime.json`：版・固定したパッケージ・全ファイルの SHA-256

`Resources/poppler/legal/` には (L)GPL ライブラリ（Poppler・cairo・GLib・libiconv・gettext の libintl・graphite2）の上流ソース、FreeType License、NSS の MPL-2.0 文書（macOS のみ。Windows 版は NSS を含まない）を置きます。取得した対象が使う分だけを取得します。`Resources/poppler/` は生成物なので Git に入れません。

取得スクリプトは次を満たさない場合に失敗します。チェックは `scripts/poppler-runtime-check.cjs` にまとめてあり、配布ビルドの検証も同じものを使います。

- 依存がすべて同梱のライブラリか OS のもの（macOS は `/usr/lib`・`/System/Library`、Windows は API set と System32 の DLL）で解決し、ライブラリのフォルダに使われないファイルがないこと
- すべてのバイナリが対象のアーキテクチャであること。macOS ではすべての Mach-O の最低 macOS が 12.0（Electron 42 の `LSMinimumSystemVersion`）以下であること。現行の固定版は arm64 が全 54 個 11.0、x64 が 11.0 と 10.13
- 固定したパッケージのすべてが何かを同梱し、それぞれのライセンスの置き場所があること
- 実行できるホストでは、同梱の `bin` と OS のフォルダ（macOS は `/usr/bin:/bin`、Windows は `System32`）だけの PATH と空のホーム・キャッシュで 3 つが起動し、フォントを埋め込んでいない Helvetica の PDF から `pdftocairo -svg` が字形を描けること（fontconfig の代替フォント解決の確認）。arm64 の Mac では x64 版を Rosetta で実行する

## 実行時の解決

`electron/services/poppler-runtime.cjs` の `getPopplerRuntime()` が、配布時は `app.asar.unpacked/Resources/poppler/<platform>-<arch>`、開発時は checkout の `Resources/poppler/<platform>-<arch>` を探します。`electron/services/tdom-engine.cjs` の `buildSpawnEnv()` は同梱の `bin` を PATH の先頭に置き、`FONTCONFIG_FILE`・`FONTCONFIG_PATH` を同梱の `fonts.conf` に向けます。同梱版が見つかると `missingEngineTools()` は `lualatex` だけを確認します。開発時に取得していない checkout と Linux では PATH から Poppler を探します。

## 配布ビルド

- `npm run dist:prep` の `scripts/bootstrap-electron-assets.cjs` が macOS と Windows で取得を実行します。macOS は `TEX64_TARGET_ARCH` があればそのアーキテクチャだけ、なければ両方を取得します。Windows は x64 を取得します。リリースの macOS ジョブは各ランナーで `npm run -s poppler:fetch -- --arch <arch>`、Windows ジョブは `npm run -s poppler:fetch -- --arch x64` を実行し、そのランナーで実行確認を通してから組み立てます。
- `package.json` の `asarUnpack` に `Resources/poppler/**` を入れています。macOS の `files` からは `win32-*`、Windows の `files` からは `darwin-*` を除きます。AppX の検査は Windows の Poppler と複製用ライブラリが入っていることを確かめ、`poppler` と `texlab` の `darwin-*` を禁止対象にしています。
- afterPack（`scripts/after-pack.cjs` → `scripts/verify-poppler-runtime.cjs`）が、パッケージ内の Poppler を marker の SHA-256 と固定したパッケージに照合し、依存・アーキテクチャ・最低 OS・legal 文書を確認し、実行できるホストでは素の環境で起動と変換を確かめます。欠けていれば macOS と Windows の配布ビルドを失敗させます。
- macOS の署名は electron-builder が他の同梱バイナリと同じく行います。`@electron/osx-sign` の走査対象に `bin` と `lib` の全ファイルが入ることを確認済みです。既存の継承 entitlements（`com.apple.security.cs.disable-library-validation` を含む）で足り、Poppler のための entitlements の追加はありません。Windows の AppX は Microsoft Store が署名します。同梱の DLL と実行ファイルは conda-forge のビルドのままで、Authenticode 署名はありません。

## 確認した結果（macOS、2026-12-02、arm64 の Mac）

- LuaLaTeX で組んだ和文（ltjsarticle、原ノ味フォント）と数式（amsmath・amssymb、Type 1 の CM / MSBM）の PDF について、同梱版（arm64、x64 を Rosetta で実行）の `pdftocairo -svg` 出力が Homebrew の poppler 26.04.0 の出力とバイト単位で一致しました。`pdftotext`・`pdfinfo` の出力も一致しました。
- 埋め込みのない Helvetica の PDF を `\includegraphics` した文書では、arm64 版の SVG が Homebrew 版と一致しました。x64 版は代替に使う macOS の Helvetica の 1 字形で、輪郭の 1 座標だけが 0.004 単位異なりました（0.0898438 と 0.09375）。単独の Helvetica の PDF では x64 版も一致しました。
- 同梱版を ad-hoc 署名で hardened runtime にして再署名した場合、継承 entitlements 付きでは動作し、entitlements なしではライブラリ検証で読み込みに失敗しました。ad-hoc 署名は Team ID を持たないためです。Developer ID で全体を同じ Team ID で署名する配布物では、この失敗は起きない見込みです（未確認）。
- フォントを埋め込んだ PDF では fontconfig を初期化しません。埋め込みのないフォントを最初に描くときだけ、利用者ごとのフォントキャッシュを作ります（この Mac では約 7 秒、2 回目以降は 0.05 秒）。

## 残る制限

- Windows 版は macOS で構成だけを確認しています（2026-12-02）。Windows での起動と変換は GitHub Actions の Windows ランナー（取得時の実行確認と `.github/workflows/windows-live-preview.yml`）で確かめます。
- poppler-data（CMap など）は同梱していません。conda-forge の libpoppler はデータの場所をビルド時の絶対パスで持ち、実行時に変えられないためです。そのため、和文フォントを埋め込まず `UniJIS-UCS2-H` などの CMap で参照する図（古い pTeX + dvipdfmx の非埋め込み出力など）は、プレビューで字が描かれません。Homebrew 版は poppler-data を読むため描けます。通常の Build の PDF は PDF.js で表示するので影響しません。
- 署名付き PDF の検証に使う NSS の `libfreebl3` は同梱していません。`pdftocairo` の描画には使いません。
- 配布物の大きさは、macOS はアーキテクチャごとに実行ファイルと dylib が約 70 MiB（gzip で約 29 MB）、Windows は `win32-x64` 全体（実行ファイル・DLL・パッケージごとの legal）で約 69 MB 増えます。`legal/` のソースが arm64 で約 71 MB 増えます。
- macOS 12 / 13 の実機、Intel Mac 実機、Developer ID 署名と公証を通した最終 .app での動作は、この確認に含まれていません。

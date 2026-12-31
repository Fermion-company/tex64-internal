# リアルタイムプレビュー

Code の設定トグルで有効化する、書きながら組版されるプレビュー。エンジンは兄弟リポジトリ **tdom-engine**（常駐 LuaLaTeX のインクリメンタル組版ランタイム、TDOM Engine）で、開発checkoutまたは同梱したコピーを別プロセスとして起動する。

- 設定: **設定 > Build > Preview > Real-time Preview**（`preview.realtime`、default on、localStorage。明示的に off にした値はそのまま）
- **ライブ専用の表示面は作らない。** Code の通常の `pdf-viewer.html` とツールバーを維持し、ページキャンバスだけを TDOM の埋め込み表示へ切り替える。PDF の表示設定に従い、既存の PDF タブまたは通常 Build の別ウィンドウを同じ状態で切り替える。
- プレビュー上の文字・数式は直接編集できる。編集は同じ Monaco モデルへ入り、未保存状態・自動保存・Undo を通常のソース編集と共有する。ソース位置が競合した場合は推測で別箇所を書き換えず、その編集を拒否する。

PDFがまだない原稿では、初回の手動ビルドを待たずに通常のPDFビューアへ紙面を表示します。常駐エンジンは原稿を開いた時点で最初のPDFの組版を始めます。ソースの入力が続いていても、開いている原稿の最初の紙面ができた時点で表示します。前回の紙面もPDFもない原稿では、常駐エンジンが原稿を開き終える前でも、最初のPDFが組み上がった時点で右ペインに表示します。二段組でも入力を続けながら次の組版結果を確認できます。タブ設定では空いている右ペインを使い、別ウィンドウ設定ではソース入力のフォーカスを保ってウィンドウを開きます。プレビューを閉じた後は同じ原稿への入力で開き直しません。プロジェクトにPDFファイルができるのは通常のBuildを実行したときです。

日本語の変換中も、エディタに入っている文字を変換中の語句ごと紙面に反映します。未保存の編集も紙面に残ります。

保存済みPDFがある場合も、初回は空いている右ペインか別ウィンドウに紙面を開きます。ソース入力中のフォーカスを保ちます。200ページを超える文書では編集中の章を優先します。章に分割できない原稿は常駐エンジンを停止し、LuaLaTeXでプレビュー用PDFを更新します。

同じプロジェクトで別の原稿を開くと、自動で開いたPDFタブや別ウィンドウもその原稿に切り替わります。紙面をクリックしたときや共通のスタイル・章を編集するときは、表示中の原稿を更新します。章に `% !TEX root` がある場合は指定先に従います。自分で開いた参考PDFはそのまま表示します。編集中にビルド済みのPDFを削除しても、ソースが残っていれば同じ紙面で入力の反映が続きます。

編集中に常駐エンジンが終了した場合は自動で再起動します。未ビルドの原稿でも直前の紙面を表示し続けます。再起動後はその間の入力も含めて紙面を更新します。同じ原稿では読んでいたページと紙面上の位置を復元します。LuaLaTeXのプレビューに切り替わる場合も拡大率を引き継ぎます。切り替え中に別のページを選ぶとそちらを表示します。

書きかけの数式などで組版がエラーになっても、ライブ表示は直前の紙面を保ちます。エラーは問題一覧に表示し、原稿を直した時点の入力から紙面への反映を続けます。AIモードへの切り替えや履歴の復元では常駐エンジンを止めません。Codeに戻ると、エンジンが開いている原稿に変わった部分だけを反映します。

原稿から読み込む章や図はエディタで開いていなくても変更が紙面へ反映されます。章を削除して組版に失敗したときは直前の紙面を保ちます。その章を戻すと追加入力なしで組版を再開します。常駐エンジンは図の差し替え通知を受けたときに内容を照合するため、サイズと更新日時が同じ図も区別できます。

プロジェクト内のスタイルやクラスを編集すると、その定義を使う本文や数式も更新されます。常駐エンジンは組版時に実際に読み込んだスタイルも監視します。初回の組版がローカルスタイルの欠落や記述ミスで止まった場合は、該当ファイルを追加または修正すると自動で組み直します。初回のエラーはPDFを別ウィンドウで開く設定でもエディタの問題一覧に表示され、修正後に消えます。復旧した紙面の数式はクリックして編集できます。

ルート原稿がサブフォルダにある場合は、原稿と同じフォルダのスタイルや章をプロジェクト直下の同名ファイルより先に読みます。紙面の数式を編集すると実際に読み込んだ章へ変更を書き戻します。常駐エンジンは文献データの組版に失敗しても本文を表示します。文献データの問題はエディタの問題一覧で確認できます。

## Beamer のスライドモード

Beamer の原稿を開き、プレビュー上部の「スライド」（英語表示では Slides）を押すと、原稿の横で1枚ずつ確認できます。下のサムネイルで移動し、「発表」でその位置から発表画面を開けます。エディタ内の再生操作は別の投影画面に送られません。

プレビューを選択した状態で → またはクリックで次の動き、← で前の段階、↓ と ↑ でスライド単位の移動、R で再生し直し、Esc で通常表示に戻ります。原稿を編集中はエディタのキー操作が優先されます。

発表者画面では、左上の全画面ボタンか F で現在のスライドだけを全画面にできます。F または Esc でメモや時計のある画面に戻ります。切り替えてもスライドとアニメーションの段階は変わりません。

質疑応答中は G で一覧を開き、サムネイルをクリックするか、矢印キーで選んで Enter を押します。別の聴衆用画面には、選ぶまで元のスライドが映ります。発表者画面そのものを投影している場合は一覧も映ります。

組版した PDF に対応する `.nav` があれば、重ね合わせのあるフレームも1枚のサムネイルにまとめます。外部ビルドの取り込みなどで対応する `.nav` がない場合は PDF のページ単位で表示します。kkbeamer のアニメーションには再生情報を含む PDF が必要です。通常の Beamer や画像の分解に失敗したページは静止画で表示します。

## ビルド設定とプレビュー用PDF

プレビューはプロジェクトで選択中のビルドプロファイルのTeXエンジンを使います。プロファイルで指定していない場合はアプリのビルド設定に従います。設定を切り替えると原稿を編集しなくても新しいエンジンで組み直します。

XeLaTeX・pdfLaTeX・upLaTeXの原稿は選択したエンジンでプレビュー用PDFを組みます。upLaTeXではDVIをdvipdfmxでPDFに変換します。標準のdvipdfmxドライバーで画像の寸法が必要なときはアプリがextractbbで取得します。必要な実行ファイルが見つからない場合は問題一覧に名前が表示されます。インストールが済むと原稿を開いたままプレビューを再開します。

LuaLaTeXの原稿はmacOS・Windows・Linuxのどれでも常駐エンジンで組みます。常駐エンジンが使うPoppler（`pdftocairo`・`pdftotext`・`pdfinfo`）はmacOS版とWindows版のアプリに同梱しているため、利用者が用意するのはTeX Liveの`lualatex`だけです（[poppler-runtime.md](poppler-runtime.md)）。入力の合間にPDFを組む方法はpdfLaTeX・XeLaTeX・upLaTeXの原稿と、Liveで扱う長さを超えた原稿に使います。入力が続いていても、同じ原稿の組版が終わるたびに紙面が更新されます。別の原稿に切り替えた後や手動のBuildを始めた後は、それ以前の組版結果を破棄します。既存のPDFタブと別ウィンドウで確認できます。組版が終わった後に対象のPDFタブを開いても最新のプレビューを表示します。プレビューの組版に失敗した場合は直前の表示を残します。Buildで保存したPDFは通常どおり利用できます。

プロジェクト内の `.tex` ファイルと同じフォルダ構成を一時フォルダに用意します。章を `\include{chapters/part}` で読み込むと、選択したエンジンは一時フォルダの `chapters` に補助ファイルを書き込みます。

プレビューは一時フォルダで組み、未保存のソースも取り込みます。章番号・ページ参照・目次は入力に合わせて更新します。同じ原稿を同じエンジンで組むときは直近の補助ファイルを再利用し、参照情報が変わった場合は最大3回まで組版します。引用や文献データが変わるとBibTeX・upBibTeX・Biberで文献一覧を更新します。本文だけの編集では生成済みの文献一覧を使います。Biberを使う新規原稿では先に本文を表示します。PDFを書き出すときはBuildを使います。プレビューをオフにすると直近のBuildのPDFが表示されます。

プレビュー用PDFの組版には通常のBuildと同じ1回30分の上限を使います。組版中に原稿が変わると、古い入力を処理しているTeXエンジンをすぐに終了し、最新の原稿で組み直します。組版が走っていないときは入力を待たずに組版を始めます。原稿のエラーは問題一覧に表示し、修正後に組版します。

16 MiBを超えるプレビュー用PDFは一時ファイルからビューアに読み込みます。各ビューアが次の紙面に切り替わるまで表示中のPDFとSyncTeXを保持します。一時ファイルが読み込めなければ再試行します。ファイルが消失した場合は原稿から再生成します。ビューアで使い終わった一時ファイルは削除します。

手動ビルドで保存したPDFへの切り替え中は、表示中の紙面を保ちます。プレビュー画面を再読み込みすると、原稿に追加入力しなくても同じ紙面が戻ります。分割表示と別ウィンドウのどちらでも使えます。

このPDFでも本文をクリックした位置から編集できます。日本語IMEは変換を確定したときに原稿へ反映します。本文でEnterを押すと段落が増え、Ctrl+Enter（MacはCommand+Enter）で編集を終えます。Escで編集中の変更を取り消せます。同じ語句が繰り返されるときは紙面での位置とソースでの出現順を照合します。章を `\input` で読み込んだ箇所では組版時のファイルと段落を照合して章のソースを更新します。

独立した数式と文中の数式はクリックしてMathLiveで編集できます。本文の折り返しや改ページで同じ段落の式が離れた場合も、PDFに記録された行の順番からクリックした式を特定します。同じ子ファイルを複数回読み込む原稿では、SyncTeXが読み込みごとに付けた番号で区別します。SyncTeXが記録した紙面の位置とソースの式が対応する場合に入力欄が開きます。入力は原稿に反映され、Enterで確定、Escでその編集を取り消します。Ctrlクリック（MacはCommandクリック）で元の行へ移動できます。プロジェクトに保存されたPDFとプレビューの位置情報は別々に扱います。

大きな原稿のクリック位置は別スレッドで照合します。大きなSyncTeXファイルはディスクに保持し、クリックしたページの位置情報を使います。独立したSyncTeXコマンドがない環境でも、組版時の位置情報からソースを特定できれば編集できます。UTF-8 BOM付きのTeXファイルはBOMを保って保存します。

## 配線

| 層 | ファイル | 役割 |
| --- | --- | --- |
| main | `electron/services/tdom-engine.cjs` | エンジン解決・spawn（`ELECTRON_RUN_AS_NODE` で `server.js`）・`/open`・編集ストリーム（`/edit`）への送信順の管理 |
| main | `electron/services/poppler-runtime.cjs` | 同梱 Poppler の解決（`Resources/poppler/<platform>-<arch>`）。`buildSpawnEnv()` が `bin` を PATH の先頭に置き、`FONTCONFIG_FILE`・`FONTCONFIG_PATH` を同梱の `fonts.conf` に向ける。見つかれば `missingEngineTools()` は `lualatex` だけを PATH で探す |
| main | `electron/handlers/tdom-engine.cjs` | IPC `tex64:tdom:{start,stop,push,edit,focus,compile-pdf,supersede-pdf,show-window-pdf}`。エンジン終了の通知 `preview:engineExited`、開いている間の紙面の通知 `preview:openingPaper` |
| preload | `electron/preload.cjs` | `window.tex64Tdom` |
| renderer | `web-src/app/code-live-preview.ts` | 設定購読・全 Monaco モデルの変更イベントを範囲のまま送る（編集を起こしたタスクの直後。同じタスク内の編集は 1 回にまとめる。IME 変換中の変更も同じ）・既存 PDF ビューアと通常の PDF 別ウィンドウへのライブ URL 配信 |
| renderer | `Resources/web/pdf-viewer.js` | 通常 PDF の last-good を保持しつつページ面を TDOM iframe に切替、ツールバー操作と直接編集イベントを中継。エンジンの `action: 'place'`（選択または右クリックの場所・文・ソース行）を受けて「Axiom に聞く」を浮かせ、`ask-axiom`（`source` 付き）をホストへ送る |
| renderer | `web-src/app/viewer.ts` | PDF iframe と Code 側のソース移動・直接編集を接続 |
| renderer | `web-src/app/editor-session/init.ts`・`live-edit-history.ts` | 表示時の原文範囲を Monaco の実変更履歴で追従し、直接編集を単一 Undo セッションとして適用。変更イベントは記録だけして、全文の再構成はエディタが 1 秒止まったときか履歴を読むときに行う |

紙面の文字を選ぶか右クリックすると、エンジン（`web/app.js`、embedded のときだけ）が `srcOf` → `/dom` の `block.source`、無ければ `/synctex` でソース行を引き、`action: 'place'`（`kind: selection | point | clear`、`pageNumber`、`text`、`rect`、`file` / `line` / `column`）を親へ postMessage する。選択が消えるかスクロールすると `clear`。この変更は tdom-engine 側（`web/app.js`）にあり、配布前に `npm run tdom:sync` で同梱コピーへ反映する。

打鍵は Monaco の変更イベントの `rangeOffset`・`rangeLength`・`text` のまま送る（`tex64:tdom:edit`）。renderer も main も全文を作らず、比べない。main は相対パスをルート原稿か子ファイル（overlay）に振り分け、エンジンの編集ストリームへ `POST /edit` する。

- 文書を開くとき、文書が切り替わったとき、ディスクの変更を取り込むとき、エンジンが再同期を求めたときだけ、renderer はルートと未保存バッファの全文を送る（`tex64:tdom:push`、`sync` 番号付き）。main はエンジンが文書を開いていなければ `POST /open` し、開いていれば同じストリームへ全文を送ってエンジンに差分だけを取らせる。
- 打鍵は直前の push の `sync` 番号を持つ。main は push の処理中に届いた打鍵をその後ろに並べ、それより古い番号の打鍵は捨てる（その内容は push の全文に入っている）。
- push の後、各ファイルの最初の変更は全文で送る。クリーンなルートや章はディスクから読まれていて、エディタの本文と改行コードや BOM が違うことがあるため。
- ストリームへの要求は 1 本ずつ順に送る（`http.Agent` の `maxSockets: 1`）。エンジンは組版を待たずに受理を返すので、待つのはローカルの往復 1 回だけ。エンジンは組版中に届いた編集を 1 つにまとめ、順番が来たときの最新の本文で組む。
- 見せる紙面が何も無い文書（エンジンが残した前回の紙面も、原稿の横の PDF も無い）では、`/open` の返事を待つ間、エンジンが先に組み上げた最初の canonical を右ペインに出す。renderer は、その文書の紙面を何も出しておらず、PDF がファイル一覧に無く、右ペインが自動のプレビューを置ける状態のときだけ push に `noPaper` を付ける（別ウィンドウ表示では付けない）。main は `firstPaper()` が何も見つけず、章だけを開く窓でもないときに、`/open` を送ってから返事が来るまで 400 ms おきに `GET /canonical.pdf?opening=<その open の openRequestId>&max=<paperLimit>` を尋ねる（`tdom-opening-paper.cjs` の `awaitFinishedPaper`）。返事の `X-Tdom-Opening` がその id のときだけ受け取り、`preview:openingPaper` で `{ sync, data }` を renderer へ送る。renderer は前回の紙面と同じ場所（`showKeptPaper`）に置き、Live が来たら通常の静的 PDF → Live の引き継ぎで替わる。
  - 出すのは全 pass を終えた canonical だけで、エンジンはその open が開いている文書のもの以外を返さない（tdom-engine docs/10 §10.4w）。この問い合わせを知らない版のエンジン（`/status` に `openingPaper: 1` が無い）には尋ねない。
  - 送らない・出さないとき: 編集側が次の push へ進んだ（`sync` が違う）、エンジンが終了した、Build がエンジンを予約している、push の後に Build の状態が変わった、PDF ができた、別の紙面か Live がすでにその場所にある、文書を離れた、PDF が `paperLimit`（搭載メモリの 1/64）より大きい。
  - その紙面を ⌘/Ctrl クリックしても（右クリックの「ソースへ移動」でも）ソースへは移らず、エラーも出さない（対応表を持つのはエンジンで、開き終わるまで尋ねられない）。main は送った紙面の文書を覚えていて（`TdomEngineService.showsOpeningPaper`）、その紙面への `synctex:reverse` には `{ ok: false, opening: true }` を `requestId` 付きで返し、renderer はその返事を捨てる（`bridge-handlers.ts`）。前回の紙面が差し替わったあとのクリックなど、ほかの「対応表が無い」は今までどおりエラーにする。Live に切り替わったあとの ⌘/Ctrl クリックは Live の経路でソースへ移る。開く間に打った文字は、これまでどおり Live が出てから紙面に入る。
  - 先の紙面を出すと、Live の枠も `/open` の返事より前に作られる（前回の紙面を出すときと同じ順）。返事のあと枠は文書の切り替え（reset）として紙面を受け取る。枠を返事のあとに作る場合（何も出ていない右ペイン）より Live が早く立つことがあるが、これは枠の立ち上がりの差で、組版が速くなるわけではない。
  - Live へ切り替わるのは、ほかの紙面（前回の紙面、Build の PDF）が下にあるときと同じ規則で、Live が今の原稿の紙面を描き終えたとき（`pdf-viewer.js` の `livePaperPresentable`）。何も出ていない右ペインでは Live の最初の描画ですぐ切り替わるので、開く間に入力した原稿では、切り替わる時刻だけを比べると先の紙面を出したほうが遅い。その間も右ペインには先の紙面が出ている。
- エンジンがストリームを失った（別の `/open`、再起動、順序の欠落）ときだけ 409 が返り、main は文書を `/open` で開き直す。要求の中身を拒否した場合（範囲外、全文の届いていない子ファイル）はストリームを残し、renderer の全文 push で揃え直す。
- 窓（200ページ超の章ごとの表示）では、表示中の章の編集と、その章が `\input` で読むファイルの編集を範囲で送る。空にして渡したほかの章の編集は送らない。ルートの編集は窓の計画を作り直すため全文 push になる。

直接編集の `sourceText`・`sourceRev`・範囲は、編集開始時に表示していた該当ファイルの原文へ固定する。ホストは Monaco モデル取得時から変更イベントの `rangeOffset`・`rangeLength`・`text` を保持し、対象より前の変更分だけ範囲を移動する。対象内の変更、原文の不一致、履歴切れ、原文のない旧送信形式は拒否する。原文と完全一致する最新のモデル状態から追跡するため、Undo で本文が戻った後も同じ範囲を再編集できる。継続中の編集は直前のモデル状態と範囲を更新して追従し、同じ数式の文字列検索で別の出現箇所へ移さない。履歴はモデルごとの弱参照で管理し、全文1個と最大4096イベント・差分約8MBを保持し、モデル破棄時に解放する。 同じMonaco版の照合には保持済みの本文を使う。過去の版を検索するためのチェックサムは変更範囲だけで更新し、編集位置を復元する前に本文が完全に一致することを確認する。

通常時は TDOM の canonical 面を表示する。編集中も数式を欠いた provisional 面は表示せず、直前の完成した紙面を保持する。未取得の数式・画像・脚注・float と初回rescueはエンジンが `pending-exact` で通知する。影響するページ群の全 chunk・フォント・文字座標・ソース対応を画面外で準備してから、まとめて切り替える。ページ数の減少は確定PDFの提示まで保留する。増分描画の座標とソース範囲はその紙面と一緒に保持し、canonical PDF へ切り替わったら対応する世代へ更新する。別文書の座標を混ぜないよう `documentEpoch` も照合する。

静的 PDF と Live は同じ紙を同じ幅で描く。Live の zoom 1 は PDF.js のページ幅（`#pdf-scroll` の幅 − 40 px）で、`pdf-viewer.js` が `paper-width` で Live に伝える（表示前と、ペインの幅が変わったとき）。読み手がどちらでも拡大しなければ、切り替え（最初の表示、Build 中の保持と再開、Live の停止、リセットのカバー）で紙の幅は変わらない。Live で拡大した幅は静的 PDF へ manual の倍率として持ち帰る。Build 中に静的 PDF で Jump した行は、Build の PDF が表示された後に `jump-recheck`（`{ file, line, column, path, token }`）でホストに問い直し、ホストが同じ `token` を `recheckToken` に付けた `sync` で答える。行が表示域の中ほど（70%）にあれば動かさず、外れていれば一度だけ動く。読み手が操作していれば問い直さない。

埋め込み直接編集はこのリリースから止めている（tdom-engine `web/app.js` の `directEditingOn()`、テスト専用の `globalThis.__tdomDirectEditing`）。止めている間はエディタが開かないので、以下の保留は効かず、`shipping-exact` 文書も編集の証明を待たずに shipping PDF を提示する。

埋め込み直接編集では、原文・SyncTeXの世代対応と入力面の移動を証明できない shipping PDF は提示しない。マクロで隠れた多段組の `shipping-exact` 文書は直前の編集可能な紙面を保ち、対応情報が揃った canonical PDF へ切り替える。通常の structured 文書は完成した増分描画を引き続き使う。

確定PDFとresidentのページ構成が違う場合は、residentに削除通知がなくても増分ページ群を保持する。編集中のページの更新には、原文範囲と全文の文字座標が同じページに一意に残る証明も必要。改ページやUndo途中で一致しない配置は、確定PDFと入力面をまとめて移すまで提示しない。

表示を保留して確定PDFが必要になった場合は、その文書epoch・原文revisionに限って短いdisplay cadenceを要求する。通常の30秒のauthority待機を外し、既存の短いdebounceと組版コストに応じた間隔は維持する。完成したresidentページ群を実際に提示できたら表示側の需要IDを解消し、すべての需要がなくなった未開始予約だけを通常のauthority cadenceへ戻す。同じ版の再保留やiframeの再生成は新しい需要IDで受け付け、別の表示側や遅延した解消通知を混ぜない。開始済みの組版を中断せず、同じrevisionの要求で追加組版やエラーの再試行を発生させない。

現在の編集のresident描画が使える場合だけ、変換・crop完了後500msの表示通知猶予を置き、原文予約から計2000msで打ち切る。改ページなど確定PDFが必須の需要・失敗・isolated fallback・export/settle/opaqueは待機しない。

ツールバーの状態はresidentの処理中、実際の組版中、画面内の旧紙面の保持を分ける。完成した増分紙面が提示済みで、裏でauthority確認の予約を待つだけの間は通常のライブ表示にする。画面内の紙面が保留されている場合は描画待ちを維持する。可視ページの判定は既存のページ・スクロールsnapshotの走査を共有する。

直接編集のカーソルと選択範囲は、表示している PDF の文字送り・行列から取得する。TDOM の `pdf-edit-geometry.js` と `/canonical/glyphs`・`/chunk-glyphs`・`/ship-glyphs` が世代別の座標を渡し、`web/direct-edit-geometry.js` が文字位置や MathLive の要素位置へ対応させる。MathLive fork の `getElementInfo()` は記号・印字範囲と親要素・分子分母の枝・行列の行列位置を公開する。空セルは実glyphと照合したSyncTeXの行基線・列位置、空分子・分母は `/canonical/source-boxes` が同じPDF世代から返す兄弟hboxを使い、対応を証明できた場合だけカーソルを置く。取得には文書epochも照合する。MathLive 自体の透明な入力面の座標は紙面のクリック位置に使わない。

数式入力では元ソースの改行・空白を保ち、MathLive の初期正規化だけで式全体を置換しない。入力中の値と表示世代が一致しない間は、直前のカーソル位置を保持する。IME の未確定文字だけは紙面の入力位置に下線付きで表示し、候補の選択・確定・取消キーは IME に渡す。文字のドラッグ選択・Shift 選択も紙面の座標を使う。直接編集中の選択では「Axiom に聞く」を重ねず、右クリックの既存経路を維持する。入力に伴うブラウザの自動スクロールは抑える。クリック位置の照合中に届いた打鍵は、対応するカーソルが確定してから適用する。隔離組版された段落にも編集範囲を渡し、増分描画の式は chunk の文字配置から照合する。同じ式・文字列が繰り返される場合は、ソースの順序と紙面の全出現箇所をまとめて照合する。

行列・分数の後ろのカーソルは、各行や分子分母の実boxとSyncTeXの祖先IDから外側hboxを証明し、括弧やkernを含む右端と基線へ置く。証明できない構造境界を最後のセルや分母の文字位置へ置き換えない。空セル・空分子分母のクリックも同じ実boxの空境界へ対応させる。

各直接編集セッションの開始時に一度 `edit-anchor` を往復し、Monaco の履歴で補正した現在の範囲と、その時点の原文を表示用の基準として返す。前の編集が未反映の旧PDFから別箇所を選んでも、この基準とそのセッションの置換によって canonical 上の位置を証明できる。初回の打鍵が先着した場合は既存の編集アンカーを使い、未読込の子ファイルはバックグラウンドで読み込んでから返信する。全文の返信は開始時の一度だけ。activation・文書epoch・session・request・開始sourceRevを照合し、別文書や閉じたセッションへの遅延返信を破棄する。

同じ旧PDF上の編集済み領域へ戻る場合は、終了済みセッションを最大32件保持し、`previousSessionId`・開始原文・範囲・最終置換の一致をホストが確認する。追跡できた現在の本文を入力面へ復元し、その原文範囲を新セッションの送信基準へ固定してから待機中の入力を適用する。本文の位置は実 `beforeinput` 選択範囲、数式の位置は MathLive atom の `modelId` で追跡し、同じ文字の反復を文字列の前後一致だけで推測しない。内部 Undo snapshot は構造を照合して atom identity も復元し、通常の挿入・削除で同じ全文へ戻った状態とは区別する。通常の LaTeX / JSON 入力にはこの内部 identity を引き継がない。受信待ちの打鍵・貼付けは既存の入力キューで保持する。原文や境界を証明できない外部変更を別の同値文字列で補わない。

再訪の記録は `getModelMetadata()` で一度に取得する論理atom情報を使う。offset・親/前兄弟の境界・深さ・identityは線形の一括走査で求め、DOM座標の測定や部分式のLaTeX直列化は行わない。返値は呼出し時点のmodel snapshotで、編集を跨いで使い回さない。PDF glyphとの対応に実表示寸法が必要な場合だけ、別の `getElementInfo()` の描画情報を読む。

canonical 更新で入力面の親ページが変わらなければDOMを挿し直さない。改ページは `moveBefore` とMathLiveの `connectedMoveCallback` でフォーカス・選択・IMEを保持し、旧ページの削除より先に入力面を移す。未対応ブラウザでは変換中の移動を待ち、通常入力のフォーカスと選択を復元する。

紙面から適用する数式の選択位置は、MathLiveの現在のUndo状態にも反映する。内容の履歴は増やさず、最初の編集まで戻した後もクリックしたセルや分子・分母から入力を続けられるようにする。行列の行・列追加/削除コマンドは変更後の内容と選択を1回記録し、Undo/Redoの各段階でその内容に対応するセルへ戻す。モデル状態の復元時は空の最終行も保持し、TeX解析時の末尾空行除去を再適用しない。

元の数式の改行・空白を保つ差分は、適用後にも保存値と照合する。環境名やtext引数の空白は有意として扱い、構造変更で別のbrace内へ余白が移る場合は、その回の正しいMathLive直列化を使う。

クリックの照合中は、canonical・増分chunk・shippingを含む表示更新を保留する。連続クリックの入力を順に渡してから、保留したソース通知を順序どおり処理し、最新の表示へ進む。文書切替時は旧文書の保留入力・表示更新を破棄する。

ライブ表示と直接編集は、送信に成功したルートTeXと同じディレクトリ・同じ名前のPDFだけを対象にする。別のPDFタブでは直ちに静的PDF表示へ戻し、そのタブへ届いた旧ライブ編集・位置照合の通知を受け付けない。独自の出力先やjobnameは、Code側がビルド結果の原文とPDFの対応を保持するまでは静的表示を使う。

編集中の入力面が別ページへ移った場合だけ、旧caretの画面内Yをできる限り保ってスクロールを追従する。新glyphのcaretで補正し、途中の手動スクロールや選択変更は優先する。同じページの更新ではスクロールを動かさない。本文のクリックとcanonical後の再配置は、forward SyncTeXと実際のword boxで絞った全出現と原文範囲の同じ対応を使う。逆位置は整合するときに更に限定し、段落後の空行を指してもforwardの証明を失わない。同じ行の複数出現は全数が一致するときだけソース列順とPDF順を対応させ、改ページ前の近い同値本文へ移さない。

通常ビルドが成功し、ビルドが組版した入力がその時点でも最新なら、紙面の所有権をビルドへ移す。同じワークスペース・PDFのタブはビルドで更新されたPDFを表示し、ライブのiframe・activation・文書epochとエンジン入力・checkpointはその下に保持する。所有権（`hold`）はライブ状態の一部としてviewerへ配布し、ビルドが新しく開いたPDFタブではviewerのready後に適用する。ライブ表示中だった場合は、そのページでビルドのPDFを開く。保持中のiframeは静的PDFの表示位置を追う。遅れて届いたライブ応答も同じ所有権で再配布するため、旧紙面へ戻らない。

通常BuildとTDOMの重い全体組版はBuild leaseで直列化する。Build開始前にローカルgateを取得するため、TDOMがまだ起動していない場合もBuild中にcold bootstrapを始めない。起動済みの同一文書へ送る軽いresident editは継続する。エンジン側leaseはcanonical・open・warmの重い処理を保留し、すでに走っているauthority childを停止してcheckpointと表示世代を保持する。Buildの成功・失敗・中止・timeoutとアプリ終了の全経路で同じtokenを解放し、watchdogも残す。

LuaLaTeXの通常Buildが成功した場合は、staging中のPDF・SyncTeX・FLS・root auxと、FLSが記録したproject入力全件のhashをimmutable cache世代へ保存する。TeXを起動する前にもproject通常ファイルを時間・件数・総byte数で制限した範囲でhashし、FLSのproject入力全件がその事前観測に存在して同じhashである場合だけcanonical候補にする。未観測入力、Build中の保存、読取競合、観測上限の超過はcacheをstatic last-goodとして残し、canonical採用だけを行わない。同じアプリ実行中に取得した候補だけを、現在のdocument/source/input epoch、lease identity、LuaLaTeX profile、PDF producer、全入力hash、SyncTeX input mapが一致する場合にTDOM canonicalへ採用する。既存residentが同じidentityなら `/canonical/build-import`、cold openなら候補付き `/open` を使い、応答まではleaseを保持する。採用の拒否や通信失敗は通常Buildの成功を取り消さず、新PDFを表示してTDOM自身のcanonicalへ戻る。ディスクcacheをアプリ再起動後のauthorityとして採用する処理は、TeX toolchain/config fingerprintが未実装のため行わない。

事前・事後hashは、Build開始前と終了後で同じbytesであったことを示す。途中で別bytesへ変わって元へ戻るABA変更や、project外のTeX system入力がBuild中に変わらないことまでは観測しない。これはFLS入力照合とは別のobservable-input制約であり、完全なhermetic Buildや永続authorityの証明として扱わない。

canonical anchorが複数のソース行を照会するときは、同じ世代のSyncTeXをvendored MIT parserで一度だけ解析するbounded helperを使う。全行のJSON group、record数、有限座標、世代とlogical/recorded path対応が完全な場合だけ既存の座標変換へ渡す。compiler/zlibがない、process失敗、期限超過、JSON欠損、変換不能のいずれでも既存の`SyncTeX` CLIへ戻り、paint証明やpublish条件は変えない。

ビルド後の最初のソース変更は `/edit` として送り、エンジンがそれを受理した時点で所有権をライブへ戻す。受理の応答にある、その編集を含みうる最初の source revision（下限）を期待値としてviewerへ配布する。静的PDFの表示中心の紙面位置を token 付きの `goto-sync` でiframeへ渡し、iframeがその token を返し（位置の確認）、期待値以上の revision を適用して完成した紙面（`ready`、または `presentationPending` が false）を持つまで静的PDFを上に残す。認証済みの局所描画は canonical の確認まで `presentationPending` のままなので、完成の判定にはどちらも使う。確認できない間は再送を続け、静的PDFを外さない。静的PDFをスクロールした場合は新しい位置を渡し直す。iframeを作り直さず、ほかの領域はcanonicalが追いつくまで直前の正しい紙面を使う。token を返さない旧エンジンでは報告された先頭ページで位置を判定する。新しいiframeを作る場合も静的PDFの表示位置から始める。ビルド中の編集を含め、その時点のエディタ本文は変更しない。通常ビルドのプロセス上限は30分で、時間切れは取消とは区別してエラー通知し、直前の正常なPDFを保持する。

ビルド開始後にエディタ・外部同期によるソース変更があった場合や未保存ソースが残る場合は、保存済みPDFが旧版であることをProblemsへ通知し、追加の打鍵を待たずに最新ソースのライブ表示を再開する。成功通知より後着した旧編集応答は採用しない。

TDOM の `closure-deferred` は resident の紙面を保持しつつ最新ソースの確定組版を予約する。`\loop\ifnum...\repeat` は閉じた構文として認識する。確定組版のエラーでは部分PDFを採用せず、修復後の編集から自動で再組版する。`/status` の canonical 情報に `runningRev`・`scheduledRev`・`fallbackReason` が入り、現在のソースに対する収束処理を確認できる。

## エンジンの解決順序（tdom-engine.cjs）

1. `TDOM_ENGINE_DIR`（明示指定時のみ。旧 `TEX64_TDOM_ENGINE_DIR` も互換対応）
2. アプリに同梱したエンジン: パッケージ版の `resources/app.asar.unpacked/Resources/tdom-engine/`、開発配置の `Resources/tdom-engine/`。古いローカル checkout は自動選択しない。

一つの段落が `\input` で複数ファイルにまたがる場合、紙面で選んだ本文や数式を元のファイルの範囲に対応付ける。 同じ本文や数式が親と子に現れる場合は、紙面での出現順と入力を展開した順を照合する。確定PDFの表示中に子ファイルを編集しても、クリック位置はそのPDFの組版時にTeXが読み込んだファイルで調べる。

使用中の LaTeX の `\newpage` が最終行の深さを差し引く定義なら、増分組版にも同じ補正を適用する。

プリアンブルの編集などで文書を開き直す際は、現在読んでいるページの表示幅と紙面上の位置を静的PDFに引き継ぎ、組版後も同じ場所を表示する。エンジンの固定版を変更したときは実画面で表示位置の引き継ぎを確認する。

**開発フロー**: engine を変更したら `npm run tdom:sync` で同梱コピーを更新し、プレビューを OFF→ON（またはアプリ再起動）する。配布用ビルドはリリース設定で指定したコミットから同梱版を生成する。

**配布**: `npm run tdom:sync` が checkout の実行用構成（engine/・host/・vendor/・server.js・web/（pdfjs 除く）・templates/・samples/）を `Resources/tdom-engine/` に複製し、`VENDOR.json` にソースコミットを記録する。`vendor/` にはruntime helperが必要とする固定版ソースとライセンスを含む。`host/` は upstream の正式なホスト統合 API で、TeX64 の配布物にもエンジンと同じ版を保持する。gitignore 済み。パッケージ前に実行する。`asarUnpack` により実ファイルは `resources/app.asar.unpacked/Resources/tdom-engine/` へ配置され、外部 Node プロセスはこの実ディレクトリから起動する。リリースCIは `.github/workflows/release.yml` の `TDOM_ENGINE_COMMIT` を同梱するため、エンジンの確定コミットと合わせる。

## 実行時の前提と保護

- 必須バイナリ: `lualatex`（managed TeX / システム texbin を PATH に前置）、poppler の `pdftocairo` / `pdftotext` / `pdfinfo`（macOS・Windows は同梱。Linux は PATH から探す）、常駐 LuaLaTeX の複製に使うライブラリ。複製用ライブラリは macOS（`tdomfork-darwin-<arch>.so`）と Windows（tdom-engine の `engine/checkpoint/tdomfork-win.c` を配布ビルドで `prebuilt/tdomfork-win32-x64.so` にしたもの）では配布ビルドで作って同梱し、Linux では初回起動時に `cc` でビルドする（PATH に `/opt/homebrew/bin` `/usr/local/bin` を追加して spawn）。どの OS でも LuaLaTeX 原稿は常駐エンジンだけを使う。`lualatex` やPopplerが見つからないときは問題一覧に名前を出し、インストール後に起動し直す。起動の一時的な失敗は間隔を広げながら試し直す。
- afterPack（`scripts/after-pack.cjs`）は、複製用ライブラリ（`scripts/verify-tdom-shim.cjs`）と Poppler（`scripts/verify-poppler-runtime.cjs`）がパッケージに無ければ macOS と Windows の配布ビルドを失敗させる。
- `.github/workflows/windows-live-preview.yml` は Windows のランナーでエンジンの同梱、複製用ライブラリのビルド、Poppler の組み立て、パッケージ配置の検査を行い、`scripts/check-live-preview-engine.cjs` で `TdomEngineService` からエンジンを起動して打鍵する（Electron の代わりに Node で動かす。打鍵はアプリと同じく変更範囲で送る）。
- `TDOM_MAX_CHECKPOINTS=8`（checkpoint 1 個 ≒ 常駐 lualatex fork 1 個 ≒ 100–300MB。エンジン既定の 64 は踏まない）。
- `TDOM_WORKDIR` は userData 配下の絶対パス（tdom-engine 側に絶対パス対応済み）。
- 数式の直接編集に使う MathLive / WYSIWYG 資産だけを `app.asar.unpacked` に展開し、`TDOM_HOST_WEB_ROOT` で外部 TDOM プロセスへ渡す。renderer 全体は公開しない。
- boot サンプルは `samples/` の実在ファイルから選ぶ（`demo-lua.tex` 優先）。既定の stress-test-ja は起動に数分かかるため使わない。
- トグル OFF・アプリ終了で SIGTERM → エンジン側の shutdown が常駐 lualatex ツリーを回収する。
- ポートは 4646 起点で空きを探す（tdom 開発サーバーの 4633 とは衝突させない）。

## 既知の制限

- TDOM の canonical が未着地のあいだは直前の通常 PDF / last-good PDF を保持する。
- Code の PDF タブはルート `.tex` と同階層の `.pdf` 名で開く。特殊な outDir を使う通常ビルドでは、先にその出力 PDF を開いておくと同じタブが更新される。
- 直接編集の文字座標抽出は横書きが対象。縦書き・Type3・回転した個別文字は水平カーソルへ変換しない。合字内部の文字境界は実 glyph の送りを分割する。
- TDOM の増分組版には Poppler が必要。常駐 LuaLaTeX の状態は macOS と Linux では `fork`、Windows では ntdll のプロセス複製（`RtlCloneUserProcess`）で保存する。
- Windows の複製先のプロセスは別のプログラムを起動できない。shell escape で外部コマンドを呼ぶブロック（minted、EPS の自動変換など）は常駐側で組めない。
- Windows は複製のたびに常駐 LuaLaTeX の専有メモリ全体をコミットに計上する。エンジンは checkpoint の本数をこの計上量で抑える。

## 実行上の注意

- workdirに空白が入るため、daemonとのパス通信はpercent-encodeと長さ付き受信を維持する。
- macOSでバックグラウンド起動によるQoS低下が疑われる場合は、LaunchServices経由で起動して確認する。
- galley停止時は `stats.diagnostics` のfork失敗・子プロセス応答を確認する。エンジン側の詳細はTDOMの現行資料を参照する。

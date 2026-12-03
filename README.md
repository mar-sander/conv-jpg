# 画像をJPGに

PC・スマートフォンのブラウザ上で、最大10枚まで画像をJPGに変換するツールです。画像の読み込み、変換、ZIP作成は端末内で行います。

## GitHub Pagesで公開する

1. ZIPを展開し、`index.html`、`vendor/`、`.nojekyll` など、展開した中身をリポジトリのルートに置きます。
2. GitHubの **Settings → Pages** を開き、公開元に **Deploy from a branch** を選びます。
3. ブランチを **main**、フォルダーを **/ (root)** に指定し、**Save** を押します。

[GitHub Pagesの公開元を設定する（GitHub公式）](https://docs.github.com/ja/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

## 開発時に起動する

Python 3 がある環境で、このフォルダを開いて実行します。

```sh
python3 -m http.server 8000
```

ブラウザで http://localhost:8000 を開きます。WebAssemblyやPDF変換も同じオリジンから読み込むため、HTTPで配信します。

- `metadata.js` はEXIFの撮影日時を読み取ります。
- `converter.js` は形式判定、画像の読み込み、JPG出力とZIP作成を担当します。
- `app.js` はファイル選択、進捗表示、保存操作を担当します。

Windows版に展開するときは、この静的ファイル一式をWebViewのローカルオリジンで配信し、ダウンロード先選択をホスト側で扱えます。

同梱ライブラリの情報は [vendor/NOTICE.txt](vendor/NOTICE.txt) にあります。

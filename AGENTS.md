# NAP のバージョン管理

GitHub に変更を push する前に、前回の push からの変更全体に合わせてアプリのバージョンを上げる。ユーザーが番号を指定した場合はその指定を使う。

- 修正や高速化はパッチ番号、互換性を保つ機能追加はマイナー番号、互換性を失う変更はメジャー番号を上げる。
- `package.json` と `package-lock.json` のルートパッケージのバージョンを揃える。今回の push 用に更新済みなら二重に上げない。
- `npm run prepare:pages` を実行し、`public/index.html` と `docs/index.html` のバージョンとビルドIDが一致することを確認して、更新分を同じ push に含める。

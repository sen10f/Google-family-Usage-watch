# Family Quota Tracker (Antigravity / OpenCode 標準プラグイン対応)

常駐デーモンを使わず、**Antigravity と OpenCode それぞれの標準プラグイン機構**でそのまま導入・手動設定でき、推論完了イベントから Cloudflare Tunnel 経由で自宅サーバー（SQLite ＋ Discord Webhook `PATCH`）へ集約するダッシュボードです。

---

## 1. クライアント導入方法（家族の各PC）

このリポジトリ自体が **Antigravity 標準プラグイン (`plugin.json`)** かつ **OpenCode 標準プラグインパッケージ (`package.json`)** のデュアル構成になっています。

### Antigravity（App / CLI / IDE）の場合

1. 通常の Antigravity プラグインと同様にインストールします（GitHub に push 済みの場合は URL、ローカルの場合はパスを指定）:
   ```bash
   agy plugin install https://github.com/sen10f/Google-family-Usage-watch
   ```
   （または Antigravity チャット欄で `/plugin install https://github.com/sen10f/Google-family-Usage-watch`）
2. **Antigravity App** の **Customizations > Installed**（または CLI の `/plugin` → **Installed** タブ）で **Family Quota Tracker** を ON にすると、**標準の設定ダイアログ**が開くので2項目を入力します:
   - **Dashboard Endpoint URL**: `https://agy-quota.example.com`
   - **Member Bearer Token**: サーバーで発行されたトークン（`agyf_...`、Cloudflare Access 併用時は `agyf_...@client_id:client_secret`）
3. これだけで `~/.config/agy-family-tracker/config.json` (`0600`) に保存され、`PostInvocation` フックが有効になります（チャットで `/family-quota-setup` を実行すると `/v1/ping` 疎通確認も可能です）。

### OpenCode（TUI / Desktop）の場合

1. 通常の OpenCode プラグインと同様にインストールします:
   ```bash
   opencode plugin add github:sen10f/Google-family-Usage-watch
   ```
2. URL とトークンの設定（以下のいずれか）:
   - **同じ PC の Antigravity で設定済みの場合**: 共通設定 `~/.config/agy-family-tracker/config.json` を自動参照するため **追加入力不要** です。
   - **OpenCode チャットから手動設定する場合**: チャット欄で以下を1回実行します（LLM には送信されずローカルで保存・疎通確認されます）:
     ```text
     /quota-setup https://agy-quota.example.com agyf_...
     ```
   - **`~/.config/opencode/opencode.jsonc` で手動設定する場合**:
     ```jsonc
     {
       "$schema": "https://opencode.ai/config.json",
       "plugins": [
         {
           "package": "github:sen10f/Google-family-Usage-watch",
           "options": {
             "endpoint_url": "https://agy-quota.example.com",
             "auth_token": "agyf_..."
           }
         }
       ]
     }
     ```

---

## 2. 自宅サーバー側のセットアップ

```bash
cd server
npm install

# メンバーごとのトークン発行（プラグイン画面に貼る URL と Token が出力されます）
npm run members -- add alice "Alice" "https://agy-quota.example.com"
npm run members -- add bob "Bob" "https://agy-quota.example.com"
```

`server/config.json` の `discord_webhook_url` 等を設定して起動します:

```bash
npm start
```

Cloudflare Tunnel 側は `deploy/cloudflared-config.yml` の通り `^/v1/(heartbeat|ping)$` のみを `http://127.0.0.1:8787` にルーティングし、それ以外は `http_status:404` で遮断します。

---

## 3. 検証コマンド

```bash
# Antigravity 公式ローダーによる厳格マニフェスト検証
agy plugin validate --strict .

# E2E テスト一式
npm test
```

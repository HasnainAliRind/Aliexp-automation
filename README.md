# AliExpress to Fruugo Feed (V1 proof of concept)

One Node.js project (Express + vanilla HTML/CSS/JS) that searches AliExpress, lets you select up to 10 products, fetches full details and SKUs, normalizes them, applies a markup, validates against the Fruugo field specification, and produces a downloadable **provisional** XML (and CSV) feed with real server-side progress.

> **V1 does not call any Fruugo API and does not list products.** It writes a feed file. Getting a feed accepted is a separate step with Fruugo.

## Verified versus assumed (read first)

The official AliExpress developer docs are rendered by JavaScript and could not be read, and no AliExpress credentials were available. So **nothing below is "live-verified"**. "Corroborated" means several independent third-party implementations agree, not that AliExpress documentation was read.

| Item | Status |
|---|---|
| Gateway `POST https://api-sg.aliexpress.com/sync`, `method` param, `sign_method=sha256`, millisecond `timestamp` | Corroborated |
| Business-call signing: HMAC-SHA256, uppercase hex, sorted name+value, empty values and `sign` excluded, **no** path prefix | Corroborated |
| Token create/refresh at `https://api-sg.aliexpress.com/rest/auth/token/create` and `/refresh`, signed with the API path (`/auth/token/create`) prepended | Corroborated. The alternative without `/rest` is tried automatically if the first returns 404. |
| Token refresh endpoint | `/auth/token/refresh` under the same base as create (corroborated). Refresh token lifetime is not reset by refreshing (one source: 30 days). |
| `aliexpress.ds.text.search` response path `aliexpress_ds_text_search_response.data.products.selection_search_product[]` with `itemId, title, itemMainPic, targetSalePrice, targetOriginalPrice, salePrice, originalPrice, itemUrl, evaluateRate, orders, score, originMinPrice.currencyCode` | Corroborated from one logged sample. The parser reports `viaKnownPath=false` internally if it had to guess. |
| `aliexpress.ds.product.get` params (`product_id, ship_to_country, target_currency, target_language`) and DTO names (`ae_item_base_info_dto, ae_multimedia_info_dto, ae_item_sku_info_dtos, ae_item_properties, logistics_info_dto`) | Corroborated from SDK models |
| SKU fields (`sku_id` or `id`, `sku_attr`, `offer_sale_price`, `sku_price`, `sku_available_stock`, `currency_code`, `ae_sku_property_dtos`) | Corroborated/partly assumed; both `sku_id` and `id` are accepted |
| `session` as the access-token parameter name | **Assumed** (brief + Java SDK). One unverified source used `access_token`; set `AE_TOKEN_PARAM` to switch. |
| Values accepted for `local` and `sortBy`; fields inside `logistics_info_dto` and `package_info_dto`; weight unit | **Unverified.** `local` defaults to `en_GB`-style and is overridable (`AE_SEARCH_LOCAL`); there is no sort control; `PackageWeight` is off unless you opt in. |
| Product URL | `itemUrl` from search; otherwise derived as `https://www.aliexpress.com/item/<id>.html` (product.get is not known to return it) |
| Fruugo field names and mandatory fields (ProductId, SkuId, EAN, Brand, Category, Title, Description, Imageurl1, StockStatus/StockQuantity, price, VATRate) | Read from Fruugo's Field Specification page |
| Fruugo accepts CSV or XML with one shared field spec; feed is a hosted URL | Read from Fruugo's Formats/Integration pages |
| **Fruugo XML wrapper elements (`<Products><Product>`)** | **Not documented on any page I could read. PROVISIONAL**, taken from the project brief. Configurable via `FRUUGO_XML_ROOT` / `FRUUGO_XML_ITEM`. Compare with Fruugo's example files before submitting a feed URL. The UI and report say so. |
| CSV header rules and encoding | Provisional (header = Fruugo field names, comma-separated, UTF-8, CRLF) |

Automated tests (`npm test`, 52 tests) are **mocked**: they prove our code handles these assumed shapes, not that AliExpress behaves this way. `npm run test:live` is the only check against the real API and is skipped without credentials.

## Replit setup

1. Create a Repl with **Import from ZIP** and upload `aliexpress-fruugo-v1.zip`.
2. In the Shell run `npm install`.
3. Add the variables below in **Secrets**.
4. Press **Run** (or `npm start`); the app binds to `0.0.0.0` and `process.env.PORT`.
5. Search a keyword, tick up to 10 products, set markup % and shipping buffer.
6. Click **Process Selected Products** and watch the stages.
7. Download the XML (or CSV) and read the per-product report.

Commands: `npm install`, `npm run dev`, `npm start`, `npm test` (mocked), `npm run test:live` (needs credentials).

## Environment variables

| Variable | Needed | Notes |
|---|---|---|
| `AE_APP_KEY`, `AE_APP_SECRET` | yes | Your Drop Shipping app (legacy `ALIEXPRESS_*` names also work). |
| `AE_ACCESS_TOKEN` | yes, unless you use OAuth | Sent as the `session` parameter. |
| `AE_REFRESH_TOKEN` | recommended | Refreshes the access token 30 minutes before expiry or on an auth error. |
| `AE_CALLBACK_URL` | for in-app OAuth | Must match the callback registered in your app, e.g. `https://<repl>.replit.app/auth/callback`. |
| `AE_API_URL` | no | Default `https://api-sg.aliexpress.com/sync`. |
| `AE_TOKEN_PARAM`, `AE_TOKEN_CREATE_URL`, `AE_TOKEN_REFRESH_URL`, `AE_SEARCH_LOCAL`, `AE_REFRESH_MARGIN_MS` | no | Overrides for the unverified items above. |
| `TARGET_COUNTRY`, `TARGET_CURRENCY`, `TARGET_LANGUAGE` | no | Default `GB`, `GBP`, `EN`. |
| `DEFAULT_MARKUP_PERCENT`, `SHIPPING_BUFFER`, `VAT_RATE`, `PRICE_DECIMALS` | no | Defaults `40`, `2`, `0`, `2`. |
| `FRUUGO_DEFAULT_CATEGORY` | for complete SKUs | Fruugo category path; AliExpress cannot supply it. |
| `FRUUGO_DEFAULT_BRAND` | optional | Only used if AliExpress lists no real brand. |
| `FRUUGO_EAN_EXEMPTION_CONFIRMED` | optional | `true` writes `EAN=EXCEP`; only if you are an eligible manufacturer. |
| `FEED_PRICE_INCLUDES_VAT` | optional | `true` writes `NormalPriceWithVAT` instead of `NormalPriceWithoutVAT`. |
| `FEED_INCLUDE_PACKAGE_WEIGHT` | optional | `true` writes `PackageWeight` (assumes AliExpress kg). |
| `FRUUGO_XML_ROOT`, `FRUUGO_XML_ITEM` | optional | Provisional wrapper names (default `Products` / `Product`). |
| `FRUUGO_USERNAME/PASSWORD/MERCHANT_ID` | not used in V1 | Placeholders only. |

Credentials stay on the server: never sent to the browser, returned by the API, or logged (error text is redacted).

## Behaviour that matters

- **Nothing mandatory is invented.** A SKU missing EAN, Brand, Category, stock or price is reported with the specific field and left out of the feed. With only AliExpress credentials set, every SKU lacks EAN and Category, so no feed is written but you get the full report. "Include entries that need attention" writes a flagged DRAFT feed.
- **Stock** comes only from `sku_available_stock`. Unknown stock is a missing field, not a guess. Out-of-stock SKUs are kept as `OUTOFSTOCK`.
- **Pricing** `(cost + shipping buffer) x (1 + markup/100)`. No currency conversion: if AliExpress returns a different currency from `TARGET_CURRENCY` the SKU is blocked with a clear message.
- Image size/background (Fruugo wants at least 500x500, white background) is **not** checked; it is flagged as a warning.
- `/feed.xml` serves the latest generated feed if your hosting keeps `data/` and is public.

## Layout

```
server.js             Express app, API routes, OAuth callback
src/config.js         env loading (AE_* + legacy aliases), safe public config
src/signature.js      HMAC-SHA256 signing
src/aliexpress.js     API client: OAuth + fallback endpoints, search, product.get, retries, error mapping
src/normalizer.js     title / description / image / SKU normalization
src/pricing.js        price formula and currency guard
src/fruugo.js         builds feed entries per SKU
src/validator.js      Fruugo field validation (GTIN check digit etc.)
src/xmlGenerator.js   XML writer + structural validator (provisional wrapper)
src/csvGenerator.js   CSV writer
src/pipeline.js       the 8 processing stages
public/               index.html, styles.css, app.js
tests/                basic.test.js (mocked), live.test.js (needs credentials)
```

## Other limitations

- Jobs live in memory (last 20); one job at a time; details are fetched sequentially with a short delay.
- Fruugo field length limits could not be retrieved; only the title is trimmed (about 80 characters).
- XML comes from a small built-in writer (xmlbuilder2 could not be installed offline). It escapes correctly and checks tag balance and ProductId/SkuId uniqueness; it is not an XSD validation.
- Express and the browser UI were not run together here; the UI was exercised in Chromium against the real pipeline with a fake AliExpress client.

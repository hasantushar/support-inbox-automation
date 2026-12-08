# Support Inbox Automation (n8n + LLMs via OpenRouter)

Two n8n workflows for the customer-support team of a multi-vendor marketplace that sells
vitamins and supplements. One order can ship in several parcels from different vendors, which
is where most support messages come from. All data here is made up.

1. **Support Inbox** (`workflows/support-inbox.json`). A webhook receives a customer message
   (email, WhatsApp, web form). The workflow removes personal data, has an LLM sort the message
   into a fixed JSON format (category, priority, sentiment, suggested action), checks the
   answer, and sends it on: urgent messages and anything uncertain go to Slack for a person,
   the rest go to the support queue. Reports of a reaction to a product always go to a person.
2. **Reply Draft Agent** (`workflows/reply-agent.json`). An n8n AI Agent with two tools,
   `get_order` and `get_policy`. Given an order ID and the cleaned message, it looks up the
   order's parcels and the relevant policy and drafts a reply, plus a list of actions for the
   support agent (refund a double charge, chase a vendor). A person approves before anything
   is sent.
3. **Error Handler** (`workflows/error-handler.json`). Any failed run posts the workflow, node
   and error to Slack, without message data.

```
POST /webhook/support-intake
  → Validate & Redact ─┬─ ok ──→ LLM (JSON schema, 3 retries) ──→ Parse & Route ─┬─ urgent / human_review → Slack → respond
                       │                                                           └─ queue ────────────────────────→ respond
                       └─ rejected / duplicate ──────────────────────────────────────────────────────────────────────→ respond

POST /webhook/reply-draft  →  AI Agent (Claude Opus) ⇄ get_order, get_policy  →  respond with draft
```

## What it handles

- **Personal data never reaches the LLM.** The customer's name, email and phone from the
  payload, plus card numbers, IBANs, Emirates IDs, emails, phone numbers and street addresses in
  the text, are replaced with tags before the API call. Tests check this.
- **Fixed output format.** The model must answer in a strict JSON schema (`response_format`), and
  `provider.require_parameters` keeps OpenRouter from routing to a provider that ignores it. The
  parse step still checks it, and a refusal, a cut-off answer, an unknown category or confidence
  under 0.7 goes to a person instead of being trusted.
- **Retries and duplicates.** The LLM call retries 3 times. A message ID is recorded only
  after it has been handled, so a message delivered twice is skipped and a failed one can be
  retried.
- **Webhook auth.** Both webhooks need a header token.
- **A person in the loop.** Nothing is sent to a customer automatically; health complaints
  always go to a person.
- **Model choice.** All model calls go through [OpenRouter](https://openrouter.ai), so a model is
  one string to change. Sorting uses `anthropic/claude-haiku-5.5` at low effort: a short message
  into fixed categories doesn't need a big model, and it costs a small fraction of Opus. If it
  errors or is down, OpenRouter falls back to `google/gemini-3.8-flash`, and the result records
  which model answered. The reply agent uses `anthropic/claude-opus-5.5`, because writing a
  correct reply from order data is harder.

## Run it

Needs Node.js 20 or 22 and an OpenRouter API key (openrouter.ai → Keys).

```sh
npx n8n@1.123                 # opens http://localhost:5678, create the owner account
```

1. **Credentials** (Overview → Credentials → Create):
   - *OpenRouter* credential: paste the API key.
   - *Header Auth* credential named `Webhook token`: name `X-Webhook-Token`, value a long random string.
2. **Import** each file in `workflows/` (Create workflow → ⋯ → Import from File). Open each
   node with a red warning and pick the credential.
3. In *Support Inbox* and *Error Handler*, open **Notify Slack** and paste a Slack
   incoming-webhook URL (or a https://webhook.site URL to watch the posts).
4. Workflow settings → **Error workflow** → *Error Handler*, on both main workflows.
5. **Activate** both workflows (toggle top right).

```sh
TOKEN=your-token
curl -s localhost:5678/webhook/support-intake -H "X-Webhook-Token: $TOKEN" \
  -H 'Content-Type: application/json' -d @samples/charged-twice.json
# pass the cleaned text from that answer to the reply agent:
curl -s localhost:5678/webhook/reply-draft -H "X-Webhook-Token: $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"order_id":"ORD-50122","redacted_text":"I was charged AED 249 twice for ORD-50122 on my card [CARD]."}'
```

| Sample | Expected |
|---|---|
| `delayed-parcel.json` | `delivery_issue`, route `queue` |
| `charged-twice.json` | `payment_issue`, route `urgent` (double charge, chargeback threat) |
| `adverse-reaction.json` | `adverse_reaction`, route `human_review` |
| `missing-fields.json` | `rejected` |
| any sample sent twice | `duplicate` |

Use `/webhook-test/...` instead of `/webhook/...` to run against the editor and watch each node.

## Test

```sh
node --test
```

Runs the Code nodes straight from the workflow JSON with mocked n8n globals: redaction,
validation, duplicate handling and routing. No n8n or API key needed.

## Before real customer data

- Data-processing agreements with the LLM vendor, Slack and the host, and an n8n instance you
  host yourself (encrypted disk, TLS, access control).
- An NER-based redaction pass (e.g. Microsoft Presidio) on top of the regexes; other people's
  names and free-form addresses are not caught.
- Execution data pruned or not saved (`EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`) so messages don't
  pile up in the n8n database.
- The seen-message list moved from workflow static data to a database table.

## Files

| Path | What |
|---|---|
| `workflows/` | n8n workflow exports, import these |
| `samples/` | made-up customer messages |
| `test/` | `node --test` checks for the Code nodes |

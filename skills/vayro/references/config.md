# Writing vayro.json

Write one tool, for a route whose whole handler you have read. You do not need an OpenAPI file. Leave `enabled` false until the user has chosen the tool. Then run `preview`. It checks every field offline and names the ones to fix, but it cannot tell whether the route exists, so compare `method`, `path` and inputs with the code yourself.

```json
{
  "version": 1,
  "name": "Bookings",
  "upstream": {
    "baseUrl": "https://bookings.example.com",
    "auth": { "mode": "none" }
  },
  "tools": [
    {
      "id": "bookings.get",
      "name": "get_booking",
      "title": "Get a booking",
      "description": "Get one booking by ID, including its status and start time in UTC.",
      "method": "GET",
      "path": "/api/bookings/{id}",
      "parameters": [
        {
          "name": "id",
          "in": "path",
          "required": true,
          "schema": { "type": "string" },
          "description": "Booking ID, for example bk_101."
        }
      ],
      "effect": "read",
      "enabled": false
    }
  ]
}
```

## Auth modes

| Mode | Who the API sees | Use it when |
|---|---|---|
| `none` | Nobody | The data is already public. |
| `static` | One account, for everyone who connects | Testing with one test account, or data every connected user may see. |
| `userKey` | The person whose key it is | Each customer has their own API key and must see only their own data. |
| `passthrough` | The person who signed in | Each customer must see only their own data, and the API has its own OAuth issuer. |

- `static` looks like `{ "mode": "static", "header": "Authorization", "scheme": "Bearer", "secretRef": "BOOKINGS_TEST_TOKEN" }`. Choose it only when the user has said that everyone who connects may see that one account. Use a test account with the least access that works. Never use an admin key to serve customers.
- `scheme` is the word sent before the credential, such as `Bearer`. Leave it out for a header like `X-Api-Key`. Never put the credential itself in the file.
- `passthrough` looks like `{ "mode": "passthrough", "issuer": "https://auth.example.com" }`. The owner first creates the project and its upstream sign-in in the Vayro dashboard. Ask them for the project ID and its revision number, then add `--project ID --expected-revision N` to the first deploy. Do not switch to `static` to get past the setup.
- `userKey` looks like `{ "mode": "userKey", "header": "X-Api-Key" }` and means each person brings their own API key. They type it on a Vayro page when they connect. It may not be enabled on this account: a deploy can answer `user_keys_unavailable`, and then nothing is published. Tell the user and stop. Never replace it with `static`, which would give everyone one account, and never ask anyone for their key.

## Fields

- **`baseUrl`**: the public HTTPS address, with any base path such as `/api/v1` and no credentials or query string. `path` is added after it, so do not repeat the base path there.
- **`id`**: keep it when you rename a tool. **`name`** is what assistants see. Both must be unique.
- **`path`**: copy it from the route. Next.js `[id]` becomes `{id}`, and each placeholder needs a required `path` parameter.
- **`in`**: `path`, `query` or `body`. A `body` parameter is one property of a JSON object body. Headers, cookies, file uploads and non-JSON bodies are not supported.
- **`effect`**: what the route does, whatever its method. `read` changes nothing. `write` creates or changes. `destructive` cancels, deletes or cannot be undone.
- **`description`**: say what comes back, what is left out, and which tool supplies an ID. Do not promise behaviour the route lacks.
- **`graphql`**: written only by `import-graphql`, after a person has reviewed the query. Never write or edit it. Changing the tool's `id`, `name`, `title`, `description`, `path` or the `baseUrl` also makes it invalid, and it has to be imported again. `enabled` and `upstream.auth` can be edited.
- Unknown fields are errors.

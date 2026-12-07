import assert from "node:assert/strict";
import { test } from "node:test";
import { MetaApiClient } from "../dist/client.js";

const client = () =>
  new MetaApiClient({ accessToken: "EAAsecret", graphVersion: "v26.0" });

for (const text of [
  "Ship: Hà Nội\nSĐT: 0901234567",
  "SALE: giảm 50%\n\n- Áo\n- Quần",
  "Size:M còn 2 cái",
  "http://example.com",
  "https://shop.vn/áo?màu=đỏ",
])
  test(`text without credentials stays as written: ${JSON.stringify(text)}`, () => {
    assert.equal(client().clean(text), text);
  });

test("a post inside a JSON tool result stays as written", () => {
  const post = { id: "1_2", message: "SALE: giảm 50%\n\n- Áo\n- Quần" };

  const result = client().clean(JSON.stringify({ data: [post] }, null, 2));

  assert.deepEqual(JSON.parse(result), { data: [post] });
});

test("a paging URL loses its access token", () => {
  assert.equal(
    client().clean(
      "https://graph.facebook.com/v26.0/1/posts?limit=5&access_token=EAAother&after=abc",
    ),
    "https://graph.facebook.com/v26.0/1/posts?limit=5&after=abc",
  );
});

test("text that parses as a URL loses its access token", () => {
  const result = client().clean("Link: /me?access_token=EAAother");

  assert.doesNotMatch(result, /EAAother/);
});

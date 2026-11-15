import assert from "node:assert/strict";
import { test } from "node:test";

import { LOGIN_PAGE } from "../src/remote/serve.js";
import { fakeChrome } from "./fake-chrome.js";

const site = () => ({ body: "<html></html>" });

test("login screen: opening it puts a fresh Chrome on the site's home page, without any fetch", async () => {
  const chrome = fakeChrome(site);
  await chrome.session.open(LOGIN_PAGE);
  assert.deepEqual(chrome.navigations, ["https://www.leclercdrive.fr/"]);
  assert.deepEqual(chrome.fetches, []);
  // Opening it again does not navigate again.
  await chrome.session.open(LOGIN_PAGE);
  assert.equal(chrome.navigations.length, 1);
});

test("login screen: a tab already on Leclerc Drive is left where it is", async () => {
  const chrome = fakeChrome(site);
  const store = { url: "https://fd9-courses.leclercdrive.fr/magasin-053701-053701/" };
  await chrome.session.fetch(store, "recherche.aspx");
  await chrome.session.open(LOGIN_PAGE);
  assert.deepEqual(chrome.navigations, [store.url]);
});

test("login screen: a home page that redirects outside Leclerc Drive is refused", async () => {
  const chrome = fakeChrome((url) =>
    url.host === "www.leclercdrive.fr" ? { redirect: "https://ailleurs.example.org/" } : { body: "" },
  );
  await assert.rejects(chrome.session.open(LOGIN_PAGE), /hors de Leclerc Drive/);
});

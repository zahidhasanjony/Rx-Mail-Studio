import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webcrypto } from "node:crypto";
import { build } from "vite";
import { demoWorkspace } from "../src/demo.ts";
import { summarizeBatch } from "../src/batch-history.ts";
import { defaultEmailTemplate } from "../src/types.ts";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";

test("compiled login restores the cloud indicator, preserves admin page access and signs out from every page", async () => {
  const output = await mkdtemp(join(tmpdir(), "rxm-auth-ui-"));
  try {
    await build({ logLevel: "silent", define: {
      "import.meta.env.VITE_SUPABASE_URL": JSON.stringify("https://rx-project.test"),
      "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify("public-test-key"),
    }, build: { outDir: output } });
    const html = await readFile(join(output, "index.html"), "utf8");
    const script = html.match(/src="(\/assets\/index-[^"]+\.js)"/)[1];
    const code = await readFile(join(output, script), "utf8");
    for (const scenario of ["owner", "editor", "member", "restored-owner", "restored-member", "stale", "slow", "offline"]) {
      const role = scenario.startsWith("restored-") ? scenario.slice(9) : scenario;
      const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://rxmail.vercel.app/", runScripts: "outside-only", pretendToBeVisual: true });
      const w = dom.window, calls = [], errors = [];
      let releaseLogin; const delayedLogin = new Promise(resolve => { releaseLogin = resolve; });
      const passwordSaves = [];
      w.PasswordCredential = class { constructor(data) { Object.assign(this, data); } };
      Object.defineProperty(w.navigator, "credentials", { value: { store: async credential => { passwordSaves.push(credential); } } });
      const account = { id: "11111111-1111-4111-8111-111111111111", username: role === "owner" ? "ZHD" : "TEAM", name: "Test account", role: role === "stale" ? "member" : role, active: true, createdAt: "2026-01-01" };
      const jwt = [Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"), Buffer.from(JSON.stringify({ sub: account.id, email: "owner@example.com", exp: Math.floor(Date.now()/1000)+3600, role: "authenticated" })).toString("base64url"), Buffer.alloc(32, 1).toString("base64url")].join(".");
      const accounts = [account];
      const selectionKey = `rxm-page-review-enabled-v1:${account.id}`;
      if (role !== "owner" || scenario === "restored-owner") w.localStorage.setItem(selectionKey, "true");

      const sample = demoWorkspace();
      const frozenBatch = { id: "55555555-5555-4555-8555-555555555555", createdAt: "2026-06-20T10:00:00Z", month: "2026-06", brand: "TOFEN", generic: "Ketotifen", period: "all", sourceIds: [], hierarchyId: "h", settings: sample.settings, profile: sample.profiles[0], mails: [{ id: "mail-one", region: "D5", structure: "ACD", to: { name: "Test RSE", email: "test@example.com" }, cc: [], subject: "Frozen subject", html: "<p>Frozen original email</p>", doctorCount: 1, rxCount: 2, status: "Prepared" }] };
      let historyAvailable = false;
      const sourceRows = sample.datasets.map(d => ({ id: d.id, active: d.active, complete: true, payload: { ...d, includedGenerics: ['Ketotifen'], availableGenerics: ['Ketotifen','Bilastine'] } }));
      const profileRows = [{ id: "cloud-only", payload: { id: "cloud-only", brand: "CLOUD ONLY", generic: "Example Generic", forms: ["TAB"] } }];
      const deletedPairs = [];
      const requests = [];
      let sharedTemplate = { ...defaultEmailTemplate };

      if (role === "stale" || scenario.startsWith("restored-")) w.localStorage.setItem("sb-rx-project-auth-token", JSON.stringify({ access_token: jwt, refresh_token: "old-refresh", token_type: "bearer", expires_at: Math.floor(Date.now()/1000)+3600, expires_in: 3600, user: { id: account.id, email: "owner@example.com" } }));
      Object.defineProperty(w, "crypto", { value: webcrypto }); Object.defineProperty(w, "indexedDB", { value: indexedDB }); Object.defineProperty(w, "IDBKeyRange", { value: IDBKeyRange });
      Object.assign(w, { structuredClone, TextEncoder, TextDecoder, Blob, Headers, Request, Response, AbortSignal, AbortController });
      w.addEventListener("error", (e) => errors.push(e.message));
      w.fetch = async (input, options) => {
        const url = new URL(typeof input === "string" ? input : input.url), body = options?.body ? JSON.parse(options.body) : {};
        const response = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
        if (url.pathname === "/auth/v1/logout") return response({});
        if (url.pathname === "/auth/v1/user") return response({ id: account.id, email: "owner@example.com", email_confirmed_at: "2026-01-01", aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01" });
        if (url.pathname.startsWith("/rest/v1/")) {
          requests.push({ path: url.pathname, method: options?.method || "GET", body, query: url.search });
          if (url.pathname.endsWith("/rxm_batches")) {
            assert.ok(historyAvailable, "Sign-in must not request batch history");
            if (url.searchParams.get("select") === "payload") {
              assert.equal(url.searchParams.get("id"), "eq." + frozenBatch.id);
              return response({ payload: frozenBatch });
            }
            assert.equal(url.searchParams.get("select"), "id,created_at,summary");
            assert.equal(url.searchParams.get("limit"), "20");
            return response([{ id: frozenBatch.id, created_at: frozenBatch.createdAt, summary: summarizeBatch(frozenBatch) }]);
          }
          if (url.pathname.endsWith("/rxm_members")) return response([{ email: "owner@example.com", role }]);
          if (url.pathname.endsWith("/rxm_workspace_defaults")) {
            if (options?.method === "POST") { sharedTemplate = body.payload; return response({}); }
            return response([{ payload: sharedTemplate }]);
          }
          if (url.pathname.endsWith("/rxm_datasets")) {
            if (options?.method === "DELETE") return response([{ id: sourceRows.pop().id }]);
            return response(sourceRows);
          }
          if (url.pathname.endsWith("/rxm_deleted_brand_pairs")) return response(deletedPairs);
          if (url.pathname.endsWith("/rxm_profiles")) {
            if (options?.method === "DELETE") {
              const index = profileRows.findIndex(row => 'eq.' + row.id === url.searchParams.get('id'));
              if (index < 0) return response([]);
              const [row] = profileRows.splice(index,1);
              deletedPairs.push({generic:row.payload.generic,brand:row.payload.brand});
              return response([{id:row.id}]);
            }
            return response(profileRows);
          }
          if (url.pathname.endsWith("/rxm_refresh_catalogue")) {
            if (profileRows.some(p => p.id === "manual-new")) return response(0);
            profileRows.push({ id: "manual-new", payload: { id: "manual-new", brand: "NEWBEX", generic: "New Generic", company: "BEXIMCO", forms: ["TAB"] } });
            return response(1);
          }
          if (url.pathname.endsWith("/rxm_hierarchies")) return response(sample.hierarchies.map(h => ({ payload: h })));
          if (url.pathname.endsWith("/rxm_analysis")){
            const q=body.q;
            if(q.kind==='specialty')return response({rows:[{specialty:'MEDICINE',doctors:2,generic:10,brand:7,gp:2,bp:1}],standing:[]});
            if(q.kind==='ff')return response({rows:[{code:'A1',total:10,own:7,doctors:2,own_doctors:1}],preparations:[]});
            if(q.kind==='targets')return response({total:1,rows:[{code:'D1',name:'Doctor Test',specialty:'MEDICINE',target:'TOFEN',target_generic:'KETOTIFEN',total:10,own:0,priority:0,declining:false,assignments:[],brands:[]}]});
            return response({rows:[]});
          }
          if (url.pathname.endsWith("/rxm_dashboard_version")) return response([1,true,sourceRows.filter(d=>d.active).map(d=>d.id).sort()]);
          if (url.pathname.endsWith("/rxm_dashboard_month")) return response({
            rows:[["ALLERGY","KETOTIFEN","TOFEN","BEXIMCO",7,"TAB",7,4],["ALLERGY","KETOTIFEN","OTHER","OTHER",3,"TAB",3,1]],
            choices:[["f","TAB","1 MG"],["s","MEDICINE"],["a","A1","A11","A111"]],days:[[body.from_month+"-01",10,7]]
          });
          if (url.pathname.endsWith("/rxm_fact_chunks")) return response(sample.datasets.map(d => ({ dataset_id: d.id, payload: d.facts })));
          return response([]);
        }
        if (url.pathname.endsWith("/rxm-auth")) {
          calls.push(body);
          if (body.action === "login" && scenario === "offline") throw new TypeError("Failed to fetch");
          if (body.action === "login" && scenario === "slow") await delayedLogin;
          if (body.action === "login") return response({ account, access_token: jwt, refresh_token: "refresh-test-token" });
          if (body.action === "me" && role === "stale") return new Response(JSON.stringify({ error: "Please sign in again." }), { status: 401, headers: { "Content-Type": "application/json" } });
          if (body.action === "me") return response({ account });
          if (body.action === "list") return response({ accounts });
          if (body.action === "create") { const created = { ...account, id: "22222222-2222-4222-8222-222222222222", username: body.username, name: body.name, role: body.role }; accounts.push(created); return response({ account: created }); }
          if (body.action === "password") return response({ ok: true });
        }
        throw new Error("Unexpected browser request " + url.pathname);
      };
      const waitFor = async (check) => { for (let i=0;i<200;i++) { if (check()) return; await new Promise((r) => setTimeout(r, 15)); } assert.fail("Expected UI state: " + w.document.body.textContent.slice(-1500) + " errors: " + errors.join("; ")); };
      const button = (text) => [...w.document.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
      const fill = (input, value) => { Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(input, value); input.dispatchEvent(new w.Event("input", { bubbles: true })); };
      const openManagement = async name => { button("Admin panel").click(); await waitFor(() => w.document.querySelector('.admin-management')); button(name).click(); await waitFor(() => w.document.querySelector('.page-heading h1').textContent.trim() === name); };
      try {
        w.eval(code.replaceAll("import.meta.url", '"https://rxmail.vercel.app/"'));
        await waitFor(() => w.document.querySelector('[aria-label="Username"]'));
        assert.ok(!w.document.querySelector(".page-review"), "Login never shows the selection tool");
        assert.equal(requests.length, 0, "The login page does not download cloud data before a mode is chosen");
        assert.equal(calls.length, 0, "Saved sessions do not delay or bypass the login page");
        if (role === "stale") {
          await waitFor(() => w.document.querySelector('[aria-label="Password"]')?.required === false); w.document.querySelector(".login-card form").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
          await waitFor(() => w.document.querySelector('[aria-label="Username"]'));
          await waitFor(() => calls.some((c) => c.action === "me"));
          await waitFor(() => w.localStorage.getItem("sb-rx-project-auth-token") === null);
          assert.ok(button("Sign in")); assert.ok(!button("Admin controls"));
          assert.deepEqual(errors, []); continue;
        }
        if (!scenario.startsWith("restored-")) {
          await waitFor(() => w.document.querySelector('[aria-label="Username"]'));
          fill(w.document.querySelector('[aria-label="Username"]'), account.username); fill(w.document.querySelector('[aria-label="Password"]'), "abcd");
          w.document.querySelector('.login-remember input').click();
          w.document.querySelector('.login-card form').dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
          if (["slow", "offline"].includes(scenario)) {
            await waitFor(() => calls.some(c => c.action === "login"));
            if (scenario === "offline") { await waitFor(() => w.document.querySelector('.login-error')); assert.ok(!button("Sign in").disabled); }
            w.document.querySelector('.login-device').click();
            await waitFor(() => w.document.querySelector('[aria-label="On this device"]'));
            releaseLogin(); await new Promise(resolve => setTimeout(resolve, 80));
            assert.ok(!w.document.querySelector('[aria-label="Cloud connected"]'), "A late sign-in cannot overwrite an explicit device choice");
            assert.equal(requests.length, 0, "Device choice does not download any cloud workspace");
            assert.equal(passwordSaves.length, 0); assert.deepEqual(errors, []); continue;
          }
          await waitFor(() => w.document.querySelector('.mode-pill[aria-label="Cloud connected"]'));
          assert.equal(w.localStorage.getItem("rxm-username-v1"), account.username);
          assert.equal(passwordSaves[0]?.password, "abcd");
          assert.ok(!Object.values(w.localStorage).some(value => value.includes('abcd')), "Never store the password in web storage");
          assert.deepEqual(calls.find((c) => c.action === "login"), { action: "login", username: account.username, password: "abcd" });
        } else {
          await waitFor(() => w.document.querySelector('[aria-label="Password"]')?.required === false); w.document.querySelector(".login-card form").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
          await waitFor(() => w.document.querySelector('.mode-pill[aria-label="Cloud connected"]'));
          assert.ok(!calls.some(c => c.action === "login"), "A saved verified session opens cloud mode without another password");
        }
        await waitFor(() => button("Sign out"));
        for (const nav of w.document.querySelectorAll('.sidebar nav,.mobile-bottom')) for (const label of ["Source files","Region hierarchy","Brand library","Sources","Hierarchy"]) assert.ok(![...nav.querySelectorAll('button')].some(b => b.textContent.trim() === label));
        assert.ok(!requests.some(r => r.path.endsWith("/rxm_batches")), "Saved email HTML never blocks sign-in");
        if(scenario==="restored-member"){
          const count=path=>requests.filter(r=>r.path.endsWith(path)).length;
          await waitFor(()=>count("/rxm_fact_chunks")>0);
          const before=count("/rxm_fact_chunks");
          button("Dashboard").click();
          await waitFor(()=>w.document.querySelector(".rx-kpi-share"));
          assert.match(w.document.querySelector(".analysis-kpis").textContent,/80.0%/);
          assert.ok(w.document.querySelector('[aria-label="Strength"]').textContent.includes("1 MG"));
          button("Last 3 months").click();
          await waitFor(()=>w.document.querySelectorAll(".rx-kpi>strong")[2]?.title==="30");
          button("Latest month").click();
          await waitFor(()=>w.document.querySelectorAll(".rx-kpi>strong")[2]?.title==="10");
          assert.equal(count("/rxm_dashboard_month"),3);
          assert.equal(count("/rxm_fact_chunks"),before);
          button("Specialty & productivity").click();
          await waitFor(()=>w.document.querySelector('.analysis-table tbody tr')?.textContent.includes('MEDICINE'));
          button("Field force").click();
          await waitFor(()=>w.document.querySelector('.analysis-table tbody tr')?.textContent.includes('A1'));
          button("Doctor targeting").click();
          await waitFor(()=>w.document.querySelector('.analysis-table tbody tr')?.textContent.includes('Doctor Test'));
          assert.equal(count("/rxm_fact_chunks"),before);
          button("Rx dashboard").click();
          await waitFor(()=>w.document.querySelector('.rx-kpi-share'));

        }
        historyAvailable = true;
        button("Batch history").click();
        await waitFor(() => button("View batch"));
        assert.ok(w.document.querySelector('.batch-row').textContent.includes("1 regional emails"));
        assert.ok(!requests.some(r => r.path.endsWith("/rxm_batches") && new URLSearchParams(r.query).get("select") === "payload"), "History lists summaries without downloading frozen emails");
        button("View batch").click();
        await waitFor(() => w.document.querySelector('.modal'));
        assert.ok(requests.some(r => r.path.endsWith("/rxm_batches") && new URLSearchParams(r.query).get("id") === "eq." + frozenBatch.id));
        w.document.querySelector('[aria-label="Preview D5"]').click();
        await waitFor(() => w.document.querySelector('iframe'));
        assert.equal(w.document.querySelector('iframe').srcdoc, frozenBatch.mails[0].html, "The selected batch retains its exact frozen email HTML");
        w.document.querySelector('.modal [aria-label="Close"]').click();
        await waitFor(() => !w.document.querySelector('iframe'));
        w.document.querySelector('.modal [aria-label="Close"]').click();
        assert.ok(w.document.querySelector(".topbar").textContent.includes(account.username));
        assert.ok(!button("Admin controls"));
        const cloudDot = w.document.querySelector('.mode-pill[aria-label="Cloud connected"]');
        assert.equal(cloudDot.textContent, "");
        assert.equal(cloudDot.title, "Cloud connected");
        assert.equal(cloudDot.querySelectorAll('.status-dot').length, 1);
        if (role === "owner") {
          await openManagement("Region hierarchy");
          await waitFor(() => button("Create version"));
          assert.ok(!button("Create version").disabled);
          await openManagement("Brand library");
        await waitFor(() => w.document.querySelector('.brand-card h2') && w.document.body.textContent.includes('TOFEN'));
        for (const brand of ["TOFEN","BILLI","MONOCAST","ATRIZIN","AXODIN","BEXIDAL","DUVENT","NASAL","CLOUD ONLY"])
          assert.ok([...w.document.querySelectorAll('.brand-card h2')].some(h => h.textContent === brand),brand+" survives partial cloud loading");
        const search = w.document.querySelector('[aria-label="Search Brand Library"]');
        fill(search,'ketotifen'); w.document.querySelector('.brand-library-search').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
        await waitFor(() => w.document.querySelectorAll('.brand-card').length === 1);
        assert.equal(w.document.querySelector('.brand-card h2').textContent,'TOFEN');
        button("Clear").click(); await waitFor(() => w.document.querySelectorAll('.brand-card').length === 9);
        assert.equal(!!button("Update catalogue"),role === "owner");
        assert.equal(w.document.querySelectorAll('[aria-label^="Delete brand pair "]').length > 0, role === 'owner');
        if (role === "owner") {
          button("Update catalogue").click();
          await waitFor(() => [...w.document.querySelectorAll('.brand-card h2')].some(h => h.textContent === 'NEWBEX'));
          button("Update catalogue").click();
          await waitFor(() => w.document.body.textContent.includes('No new Beximco pairs found'));
          assert.equal(w.document.querySelectorAll('.brand-card').length,10);
          w.document.querySelector('[aria-label="Delete brand pair CLOUD ONLY Example Generic"]').click();
          await waitFor(() => button('Delete brand pair'));
          assert.match(w.document.querySelector('.modal').textContent,/saved email batches stay available/);
          button('Cancel').click();
          assert.ok(!requests.some(r=>r.method==='DELETE' && r.path.endsWith('rxm_profiles')));
          w.document.querySelector('[aria-label="Delete brand pair CLOUD ONLY Example Generic"]').click();
          await waitFor(() => button('Delete brand pair')); button('Delete brand pair').click();
          await waitFor(() => !w.document.querySelector('[aria-label="Delete brand pair CLOUD ONLY Example Generic"]'));
          assert.equal(w.document.querySelectorAll('.brand-card').length,9);
          button('Update catalogue').click();
          await waitFor(() => w.document.body.textContent.includes('No new Beximco pairs found'));
          assert.ok(![...w.document.querySelectorAll('.brand-card h2')].some(h=>h.textContent==='CLOUD ONLY'));
        }
        }
        button("Settings").click();
        await waitFor(() => button("Save my defaults"));
        if (role === "owner") {
          await waitFor(() => button("Publish team default"));
          assert.ok(button("Publish team default").disabled);
          const toggle = [...w.document.querySelectorAll("label")].find(l => l.textContent.includes("Make this the default for all users")).querySelector("input");
          toggle.click();
          await waitFor(() => !button("Publish team default").disabled);
          button("Publish team default").click();
          await waitFor(() => requests.some(r => r.path.endsWith("rxm_workspace_defaults") && r.method === "POST"));
          assert.equal(sharedTemplate.subject, defaultEmailTemplate.subject);
          assert.equal(sharedTemplate.personalCc, undefined, "Publishing shared wording never shares personal contacts");
        } else {
          assert.ok(!button("Publish team default"));
          assert.ok(!w.document.querySelector('.settings-body .email-template-editor'));
        }
        if (role === "owner") {
        await openManagement("Region hierarchy");
        await waitFor(() => button("Create version"));
        assert.equal(button("Create version").disabled, role !== "owner");
        assert.equal(button("Upload hierarchy").disabled, role !== "owner");
        assert.equal(!!button("Download full hierarchy"), role === "owner");
        await openManagement("Source files");
        await waitFor(() => w.document.querySelector(".source-row"));
        assert.equal(!!button("Delete"), role === "owner");
        if (role === "owner") {
          button("Delete").click();
          await waitFor(() => button("Delete source"));
          assert.match(w.document.querySelector(".modal").textContent, /batch history remain available/);
          button("Cancel").click();
          assert.ok(!requests.some(r => r.method === "DELETE" && r.path.endsWith("rxm_datasets")), "Cancel leaves the source in place");
          button("Delete").click(); await waitFor(() => button("Delete source")); button("Delete source").click();
          await waitFor(() => !w.document.querySelector(".source-row"));
          assert.ok(requests.some(r => r.method === "DELETE" && r.path.endsWith("rxm_datasets")));
        }
        }
        if (role === "owner") {
          await waitFor(() => button("Admin panel")); button("Admin panel").click();
          await waitFor(() => w.document.querySelector('.users-table tbody tr'));
          const reviewSwitch = w.document.querySelector('[role="switch"][aria-label="Enable page selection"]');
          assert.ok(reviewSwitch, "Only admin panel provides selection control");
          assert.equal(reviewSwitch.getAttribute("aria-checked"), scenario === "restored-owner" ? "true" : "false");
          assert.equal(!!w.document.querySelector(".page-review"), scenario === "restored-owner", "Admin preference restores; default is off");
          if (scenario === "restored-owner") { reviewSwitch.click(); await waitFor(() => !w.document.querySelector(".page-review")); }
          reviewSwitch.click(); await waitFor(() => w.document.querySelector(".page-review"));
          assert.equal(w.localStorage.getItem(selectionKey), "true");
          button("Select changes").click();
          await waitFor(() => button("Done selecting"));
          reviewSwitch.click(); await waitFor(() => !w.document.querySelector(".page-review"));
          assert.equal(w.localStorage.getItem(selectionKey), "false", "Admin can deactivate even during selection");
          reviewSwitch.click(); await waitFor(() => w.document.querySelector(".page-review"));

          const form = w.document.querySelector('.user-create form'), inputs = form.querySelectorAll('input');
          fill(inputs[0], "SBM01"); fill(inputs[1], "Test member"); fill(inputs[2], "newpass");
          form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
          await waitFor(() => w.document.querySelectorAll('.users-table tbody tr').length === 2);
          assert.equal(calls.find((c) => c.action === "create").password, "newpass");
          assert.equal(inputs[2].value, "", "Clear password after successful creation");
          w.document.querySelector('[aria-label="Reset password for SBM01"]').click();
          await waitFor(() => w.document.querySelector('.user-editor input'));
          fill(w.document.querySelector('.user-editor input'), "replacement");
          w.document.querySelector('.user-editor form').dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
          await waitFor(() => !w.document.querySelector('.user-editor'));
          assert.equal(calls.find((c) => c.action === "password").password, "replacement");
        } else {
          assert.ok(!button("Admin panel")); assert.ok(!button("Manage users"));
          for (const label of ["Source files", "Region hierarchy", "Brand library", "Review hierarchy", "Set up hierarchy", "Upload Rx files"]) assert.ok(!button(label), label + " is admin only");
          const file = w.document.querySelector('[aria-label="Upload Rx files"]');
          assert.ok(file.disabled); Object.defineProperty(file,'files',{configurable:true,value:[new w.File(['x'],'denied.xlsx')]}); file.dispatchEvent(new w.Event('change',{bubbles:true}));
          assert.ok(!w.document.querySelector('.modal'), "Non-admin upload input cannot start an import");
          assert.ok(!w.document.querySelector(".page-review"), "Stored enabled flag cannot expose selection to non-admin roles");
          assert.ok(!w.document.querySelector('[aria-label="Enable page selection"]'));
        }
        [...w.document.querySelectorAll("aside nav button")].find(b => b.textContent.trim().startsWith("Generate emails")).click();
        await waitFor(() => button("Sign out"));
        button("Sign out").click();
        await waitFor(() => button("Sign in") && !w.document.querySelector('.mode-pill[aria-label="Cloud connected"]'));
        assert.equal(w.localStorage.getItem("sb-rx-project-auth-token"), null);
        assert.ok(!w.document.querySelector(".page-review"), "Sign-out removes admin selection immediately");
        assert.ok(!button("Admin controls")); assert.ok(!button("Admin panel"));
        await waitFor(() => w.document.querySelector('.login-device'));
        w.document.querySelector('.login-device').click();
        await waitFor(() => w.document.querySelector('[aria-label="On this device"]'));
        assert.ok(!button("Source files")); assert.ok(!button("Region hierarchy")); assert.ok(!button("Brand library"));
        assert.ok(!w.document.querySelector(".source-row"), "Signing out does not leave cloud imports visible in the device workspace");
        assert.deepEqual(errors, []);
      } finally { w.close(); }
    }
  } finally { await rm(output, { recursive: true, force: true }); }
});

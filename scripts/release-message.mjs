import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const requiredEnv = [
  "VERSION",
  "XRAY_LINK",
  "SURVEY_LINK",
  "RELEASE_NOTES_BASE_URL",
  "KIWI_GRAPHQL_URL",
  "KIWI_INCLUDED_CONTENT_PAYLOAD",
  "JIRA_BASE_URL",
  "JIRA_EMAIL",
  "JIRA_API_TOKEN"
];

for (const key of requiredEnv) {
  if (!process.env[key] || !process.env[key].trim()) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const VERSION = process.env.VERSION.trim();
const XRAY_LINK = process.env.XRAY_LINK.trim();
const SURVEY_LINK = process.env.SURVEY_LINK.trim();
const RELEASE_NOTES_BASE_URL = process.env.RELEASE_NOTES_BASE_URL.trim().replace(/\/+$/, "");
const KIWI_GRAPHQL_URL = process.env.KIWI_GRAPHQL_URL.trim();
const JIRA_BASE_URL = process.env.JIRA_BASE_URL.trim().replace(/\/+$/, "");
const JIRA_EMAIL = process.env.JIRA_EMAIL.trim();
const JIRA_API_TOKEN = process.env.JIRA_API_TOKEN.trim();
const KIWI_EXTRA_HEADERS_JSON = process.env.KIWI_EXTRA_HEADERS_JSON || "{}";

function parseJson(value, fallback, label) {
  try {
    return JSON.parse(value);
  } catch (error) {
    if (fallback !== undefined) return fallback;
    throw new Error(`Invalid JSON for ${label}: ${error.message}`);
  }
}

function replaceVersionDeep(input, version) {
  if (typeof input === "string") return input.replaceAll("__VERSION__", version);
  if (Array.isArray(input)) return input.map((item) => replaceVersionDeep(item, version));
  if (input && typeof input === "object") {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      out[k] = replaceVersionDeep(v, version);
    }
    return out;
  }
  return input;
}

function collectJiraKeys(node, keys = new Set()) {
  if (Array.isArray(node)) {
    for (const item of node) collectJiraKeys(item, keys);
    return keys;
  }

  if (node && typeof node === "object") {
    for (const value of Object.values(node)) {
      if (typeof value === "string") {
        const matches = value.match(/[A-Z][A-Z0-9]+-\d+/g) || [];
        for (const match of matches) keys.add(match);
      } else {
        collectJiraKeys(value, keys);
      }
    }
  }

  return keys;
}

function jiraAuthHeader(email, token) {
  const basic = Buffer.from(`${email}:${token}`).toString("base64");
  return `Basic ${basic}`;
}

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

function isAllowedPriority(priorityName) {
  const p = normalize(priorityName);
  return p === "critical" || p === "high" || p === "medium" || p === "highest" || p === "p1" || p === "p2" || p === "p3";
}

function issueToLine(issue) {
  const key = issue.key;
  const summary = issue.fields?.summary || "(no summary)";
  const url = `${JIRA_BASE_URL}/browse/${key}`;
  return `- ${key} - ${summary} (${url})`;
}

function buildReleaseNotesUrl(version) {
  return `${RELEASE_NOTES_BASE_URL}/${encodeURIComponent(version)}`;
}

async function fetchIncludedContentKeys(version) {
  const payloadTemplate = parseJson(process.env.KIWI_INCLUDED_CONTENT_PAYLOAD, undefined, "KIWI_INCLUDED_CONTENT_PAYLOAD");
  const payload = replaceVersionDeep(payloadTemplate, version);
  const extraHeaders = parseJson(KIWI_EXTRA_HEADERS_JSON, {}, "KIWI_EXTRA_HEADERS_JSON");

  const response = await fetch(KIWI_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...extraHeaders
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GetIncludedContent call failed (${response.status}): ${text}`);
  }

  const json = await response.json();
  if (json.errors?.length) {
    throw new Error(`GetIncludedContent returned errors: ${JSON.stringify(json.errors)}`);
  }

  const keys = [...collectJiraKeys(json.data)];
  if (!keys.length) {
    throw new Error("No JIRA keys found in release notes response. Check GraphQL payload mapping.");
  }

  return keys;
}

function chunk(array, size) {
  const result = [];
  for (let i = 0; i < array.length; i += size) {
    result.push(array.slice(i, i + size));
  }
  return result;
}

async function fetchJiraIssues(issueKeys) {
  const allIssues = [];
  const groups = chunk(issueKeys, 200);

  for (const group of groups) {
    const query = {
      jql: `key in (${group.join(",")})`,
      startAt: 0,
      maxResults: 500,
      fields: ["summary", "issuetype", "priority"]
    };

    const response = await fetch(`${JIRA_BASE_URL}/rest/api/3/search`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: jiraAuthHeader(JIRA_EMAIL, JIRA_API_TOKEN)
      },
      body: JSON.stringify(query)
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`JIRA search failed (${response.status}): ${text}`);
    }

    const data = await response.json();
    for (const issue of data.issues || []) {
      allIssues.push(issue);
    }
  }

  return allIssues;
}

function classifyIssues(issues) {
  const features = [];
  const defects = [];

  for (const issue of issues) {
    const typeName = issue.fields?.issuetype?.name || "";
    const priorityName = issue.fields?.priority?.name || "";

    if (!isAllowedPriority(priorityName)) continue;

    const type = normalize(typeName);
    if (type === "story") {
      features.push(issue);
      continue;
    }

    if (type === "bug" || type === "defect") {
      defects.push(issue);
    }
  }

  return { features, defects };
}

function buildMessage({ version, surveyLink, xrayLink, releaseNotesUrl, features, defects }) {
  const featureLines = features.length ? features.map(issueToLine).join("\n") : "- (none)";
  const defectLines = defects.length ? defects.map(issueToLine).join("\n") : "- (none)";

  return [
    `Hi all, great news: Version ${version} has been released!`,
    "",
    "I will share the workflow survey link, please document your overall test result there. " +
      `The test results are available ${surveyLink}.`,
    "",
    `Please use the XRAY test execution for detailed documentation of your test results: ${xrayLink}`,
    "",
    "-------------------------",
    "",
    "Release contents",
    "Features:",
    featureLines,
    "",
    "Defects:",
    defectLines,
    "",
    "-------------------------",
    "",
    `For further details see the release notes: ${releaseNotesUrl}.`,
    "",
    "Happy testing!"
  ].join("\n");
}

async function main() {
  const releaseNotesUrl = buildReleaseNotesUrl(VERSION);

  console.log(`Loading included content for version ${VERSION}...`);
  const issueKeys = await fetchIncludedContentKeys(VERSION);
  console.log(`Found ${issueKeys.length} issue keys from release notes.`);

  console.log("Loading issue metadata from JIRA...");
  const issues = await fetchJiraIssues(issueKeys);
  console.log(`Loaded ${issues.length} issues from JIRA.`);

  const { features, defects } = classifyIssues(issues);

  const message = buildMessage({
    version: VERSION,
    surveyLink: SURVEY_LINK,
    xrayLink: XRAY_LINK,
    releaseNotesUrl,
    features,
    defects
  });

  const outDir = path.resolve("output");
  fs.mkdirSync(outDir, { recursive: true });

  const outPath = path.join(outDir, "release-message.txt");
  fs.writeFileSync(outPath, message, "utf8");

  console.log("Release message written to output/release-message.txt");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

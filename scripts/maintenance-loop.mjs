#!/usr/bin/env node

const GITHUB_API = "https://api.github.com";
const DEFAULT_LABELS = ["maintenance", "agent:todo", "ci-failure"];

const LABEL_DEFINITIONS = {
  maintenance: {
    color: "0E8A16",
    description: "Automated repository maintenance",
  },
  "agent:todo": {
    color: "5319E7",
    description: "Ready for an agent to investigate or repair",
  },
  "ci-failure": {
    color: "D73A4A",
    description: "Created from a failed CI or maintenance signal",
  },
};

const command = process.argv[2] ?? "report";

function env(name, fallback = "") {
  return process.env[name] ?? fallback;
}

function requireEnv(name) {
  const value = env(name);
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function repoParts() {
  const repository = requireEnv("GITHUB_REPOSITORY");
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY value: ${repository}`);
  }
  return { owner, repo };
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function parseLabels(value = "") {
  const labels = value
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
  return unique(labels.length > 0 ? labels : DEFAULT_LABELS);
}

function runUrl() {
  const server = env("GITHUB_SERVER_URL", "https://github.com");
  const repository = env("GITHUB_REPOSITORY");
  const runId = env("GITHUB_RUN_ID");
  return repository && runId ? `${server}/${repository}/actions/runs/${runId}` : "";
}

async function request(path, options = {}) {
  const token = requireEnv("GITHUB_TOKEN");
  const response = await fetch(new URL(path, GITHUB_API), {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...options.headers,
    },
  });

  if (response.status === 204) {
    return null;
  }

  const text = await response.text();
  const data = text ? JSON.parse(text) : null;

  if (!response.ok) {
    const message = data?.message ?? response.statusText;
    const error = new Error(`${options.method ?? "GET"} ${path} failed: ${message}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

async function ensureLabels(owner, repo, labels) {
  for (const name of labels) {
    const definition = LABEL_DEFINITIONS[name] ?? {
      color: "C5DEF5",
      description: "Managed by the maintenance loop",
    };

    try {
      await request(`/repos/${owner}/${repo}/labels/${encodeURIComponent(name)}`);
    } catch (error) {
      if (error.status !== 404) {
        console.warn(`Could not read label ${name}: ${error.message}`);
        continue;
      }

      try {
        await request(`/repos/${owner}/${repo}/labels`, {
          method: "POST",
          body: JSON.stringify({ name, ...definition }),
        });
      } catch (createError) {
        if (createError.status !== 422) {
          console.warn(`Could not create label ${name}: ${createError.message}`);
        }
      }
    }
  }
}

async function findOpenIssue(owner, repo, title, labels) {
  const params = new URLSearchParams({
    state: "open",
    labels: labels.slice(0, 2).join(","),
    per_page: "100",
  });
  const issues = await request(`/repos/${owner}/${repo}/issues?${params}`);
  return issues.find((issue) => !issue.pull_request && issue.title === title);
}

function commandsBlock() {
  const commands = env("MAINTENANCE_COMMANDS").trim();
  if (!commands) {
    return "See the failing workflow run for the exact command and logs.";
  }
  return `\`\`\`bash\n${commands}\n\`\`\``;
}

function baseBody({ status, mode, extra = "" }) {
  const url = runUrl();
  const lines = [
    "## Signal",
    "",
    `The \`${mode}\` maintenance loop reported \`${status}\`.`,
    "",
    `- Workflow: \`${env("GITHUB_WORKFLOW", "Maintenance Loop")}\``,
    `- Job: \`${env("GITHUB_JOB", "unknown")}\``,
    `- Branch: \`${env("GITHUB_REF_NAME", "unknown")}\``,
    `- Trigger: \`${env("GITHUB_EVENT_NAME", "unknown")}\``,
  ];

  if (url) {
    lines.push(`- Run: ${url}`);
  }

  lines.push(
    "",
    "## Reproduction",
    "",
    commandsBlock(),
    "",
    "## Agent task",
    "",
    "1. Inspect the failing run and reproduce locally when practical.",
    "2. Make the smallest safe code, test, docs, or workflow change on a branch.",
    "3. Run the relevant verification commands.",
    "4. Open a draft pull request and link this issue.",
    "",
    "Guardrails: do not publish packages, do not change secrets, and do not push directly to `master`.",
  );

  if (extra) {
    lines.push("", extra.trim());
  }

  return lines.join("\n");
}

function eventComment(status, mode) {
  const url = runUrl();
  const lines = [
    `### Maintenance loop ${status}: ${new Date().toISOString()}`,
    "",
    `Mode: \`${mode}\``,
  ];
  if (url) {
    lines.push(`Run: ${url}`);
  }
  return lines.join("\n");
}

async function report({
  status = env("MAINTENANCE_STATUS", "failure"),
  mode = env("MAINTENANCE_MODE", env("GITHUB_JOB", "maintenance")),
  title = env("MAINTENANCE_ISSUE_TITLE"),
  labels = parseLabels(env("MAINTENANCE_LABELS")),
  extra = env("MAINTENANCE_BODY"),
} = {}) {
  const { owner, repo } = repoParts();
  const issueTitle = title || `Maintenance loop failure: ${mode}`;
  await ensureLabels(owner, repo, labels);
  const existing = await findOpenIssue(owner, repo, issueTitle, labels);

  if (status === "success") {
    if (!existing || env("MAINTENANCE_CLOSE_ON_SUCCESS", "true") === "false") {
      console.log(`No open issue to close for ${mode}.`);
      return;
    }

    await request(`/repos/${owner}/${repo}/issues/${existing.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: eventComment("recovered", mode) }),
    });
    await request(`/repos/${owner}/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
    console.log(`Closed recovered issue #${existing.number}: ${issueTitle}`);
    return;
  }

  const body = baseBody({ status, mode, extra });
  if (existing) {
    await request(`/repos/${owner}/${repo}/issues/${existing.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: eventComment("still failing", mode) }),
    });
    console.log(`Updated existing issue #${existing.number}: ${issueTitle}`);
    return;
  }

  const issue = await request(`/repos/${owner}/${repo}/issues`, {
    method: "POST",
    body: JSON.stringify({ title: issueTitle, body, labels }),
  });
  console.log(`Created issue #${issue.number}: ${issueTitle}`);
}

function parseWorkflowSpec(spec) {
  const [file, ...nameParts] = spec.split(":");
  return {
    file: file.trim(),
    name: (nameParts.join(":") || file).trim(),
  };
}

async function latestCompletedRun(owner, repo, workflowFile, branch) {
  const params = new URLSearchParams({
    branch,
    status: "completed",
    per_page: "1",
  });
  const data = await request(
    `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?${params}`,
  );
  return data.workflow_runs?.[0] ?? null;
}

async function sentinel() {
  const { owner, repo } = repoParts();
  const branch = env("SENTINEL_BRANCH", "master");
  const maxAgeHours = Number(env("SENTINEL_MAX_AGE_HOURS", "36"));
  const checksRunAge = Number.isFinite(maxAgeHours) && maxAgeHours > 0;
  const workflowSpecs = env("SENTINEL_WORKFLOWS", "ci.yml:CI,compat.yml:Compatibility")
    .split(",")
    .map((spec) => spec.trim())
    .filter(Boolean)
    .map(parseWorkflowSpec);

  const findings = [];
  const now = Date.now();

  for (const workflow of workflowSpecs) {
    const run = await latestCompletedRun(owner, repo, workflow.file, branch);
    if (!run) {
      findings.push(`- ${workflow.name}: no completed run found on \`${branch}\`.`);
      continue;
    }

    const completedAt = Date.parse(run.updated_at ?? run.created_at);
    const ageHours = Number.isFinite(completedAt) ? (now - completedAt) / 36e5 : 0;

    if (run.conclusion !== "success") {
      findings.push(
        `- ${workflow.name}: latest completed run concluded \`${run.conclusion}\` (${run.html_url}).`,
      );
      continue;
    }

    if (checksRunAge && ageHours > maxAgeHours) {
      findings.push(
        `- ${workflow.name}: latest successful run is ${ageHours.toFixed(1)} hours old (${run.html_url}).`,
      );
    }
  }

  await report({
    status: findings.length > 0 ? "failure" : "success",
    mode: "hourly sentinel",
    title: "Maintenance loop failure: hourly sentinel",
    extra:
      findings.length > 0
        ? ["## Sentinel findings", "", ...findings].join("\n")
        : "",
  });

  if (findings.length > 0) {
    process.exitCode = 1;
  }
}

try {
  if (command === "sentinel") {
    await sentinel();
  } else if (command === "report") {
    await report();
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

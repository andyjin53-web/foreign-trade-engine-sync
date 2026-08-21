export async function isPathAllowedByRobots(baseUrl, userAgent = "*") {
  try {
    const url = new URL("/robots.txt", baseUrl).toString();
    const response = await fetch(url, {
      headers: {
        "user-agent": "Mozilla/5.0"
      }
    });
    if (!response.ok) {
      return { allowed: true, reason: `robots_unavailable_${response.status}` };
    }
    const text = await response.text();
    return evaluateRobots(text, userAgent);
  } catch (error) {
    return { allowed: true, reason: `robots_error_${error instanceof Error ? error.message : "unknown"}` };
  }
}

function evaluateRobots(content, userAgent) {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

  let active = false;
  const disallow = [];

  for (const line of lines) {
    const [rawKey, ...rest] = line.split(":");
    if (!rawKey || rest.length === 0) {
      continue;
    }
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(":").trim();

    if (key === "user-agent") {
      active = value === "*" || value.toLowerCase() === userAgent.toLowerCase();
      continue;
    }

    if (active && key === "disallow" && value) {
      disallow.push(value);
    }
  }

  return {
    allowed: disallow.length === 0 || !disallow.includes("/"),
    reason: disallow.length ? `disallow:${disallow.join(",")}` : "no_global_disallow"
  };
}

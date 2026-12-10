/**
 * Shared documentation interactions for /help and /guide (pages/docs.js).
 * Replaces inline scripts and onclick attributes for strict CSP (`script-src 'self'`).
 */

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

function flashCopied(button) {
  const prev = button.dataset.origLabel || button.textContent || "▢ Copy";
  button.dataset.origLabel = prev;
  button.textContent = "✓ Copied";
  button.classList.add("copied");
  setTimeout(() => {
    button.textContent = prev;
    button.classList.remove("copied");
  }, 1600);
}

document.addEventListener("click", async (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;

  const exampleBtn = target.closest("[data-copy-example]");
  if (exampleBtn instanceof HTMLElement) {
    const container = exampleBtn.closest(".example-block, .example");
    const pre = container?.querySelector("pre");
    if (!pre) return;
    const command = pre.innerText
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n")
      .trim();
    await writeClipboard(command);
    flashCopied(exampleBtn);
    return;
  }

  const snippetBtn = target.closest("[data-copy-snippet]");
  if (snippetBtn instanceof HTMLElement) {
    const text = snippetBtn.dataset.copySnippet || "";
    if (!text) return;
    await writeClipboard(text);
    flashCopied(snippetBtn);
  }
});

// Synchronized ScrollSpy for Left Sidebar and Right Table of Contents (/guide)
const trackedSections = document.querySelectorAll("article[id], section[id]");
const leftNavLinks = document.querySelectorAll(".sidebar .nav-link");
const rightTocLinks = document.querySelectorAll(".right-toc .toc-link");

if (trackedSections.length > 0 && (leftNavLinks.length > 0 || rightTocLinks.length > 0)) {
  function updateActiveTOC() {
    let current = "";
    const scrollPos = window.scrollY + 140;

    trackedSections.forEach((section) => {
      if (section instanceof HTMLElement && section.offsetTop <= scrollPos) {
        current = section.getAttribute("id") || "";
      }
    });

    if (!current && trackedSections.length > 0) {
      current = trackedSections[0].getAttribute("id") || "";
    }

    leftNavLinks.forEach((link) => {
      link.classList.toggle("active", link.getAttribute("href") === `#${current}`);
    });

    rightTocLinks.forEach((link) => {
      link.classList.toggle("active", link.getAttribute("href") === `#${current}`);
    });
  }

  window.addEventListener("scroll", updateActiveTOC, { passive: true });
  window.addEventListener("DOMContentLoaded", updateActiveTOC);
  updateActiveTOC();
}

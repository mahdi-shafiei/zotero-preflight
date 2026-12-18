# Security Policy

## Supported Versions

Preflight is pre-release. Security fixes target the latest release and the current `main` branch.

## Reporting a Vulnerability

Please report suspected vulnerabilities privately through GitHub's private vulnerability
reporting: open the repository's **Security** tab and choose **Report a vulnerability**, or go to
<https://github.com/mahdi-shafiei/zotero-preflight/security/advisories/new>. Do not open a public
issue, pull request or discussion for a suspected vulnerability.

Include:

- the Preflight version (Zotero, Tools → Plugins) and the Zotero version (Help → About Zotero);
- the operating system and its version;
- a minimal reproduction or proof of impact, using a library you can share;
- any known mitigations.

Reports are acknowledged as soon as practical and investigated privately, and disclosure is
coordinated with the reporter once a fix or mitigation is available.

## Scope

Preflight's contract is that nothing is written to a library until a person has seen it in the
preview and selected it. Security-sensitive areas include:

- any way to make an apply write, merge, move to the Trash or rename something the preview did not
  list, or touch an item, attachment or file outside what was selected;
- anything that sends library contents, or an API key set in the preferences (OpenAlex, USPTO), to
  a service other than the metadata services the documentation names;
- anything that runs a value from a library, a metadata response or a file as code;
- the update path: `update.json`, the release assets and the CI and release automation under
  `.github/`.

# Setting up Paper Reconciler

Paper Reconciler is a Zotero 10 plugin. This guide gets the plugin file, installs it, and shows
where its settings are. To use it once it is installed, see the [usage guide](usage.md).

Nothing in this guide touches your library. Installing the plugin adds a menu and a settings pane;
the plugin writes to your library only when you select changes in its preview and press
**Apply Selected**.

## 1. Get the plugin file

The plugin is one `.xpi` file. Download it from a release, or build it from source.

### Download it from a release

Each release carries the plugin as `paper-reconciler.xpi`. Download it from the
[latest release](https://github.com/mahdi-shafiei/paper-reconciler/releases/latest/download/paper-reconciler.xpi).
In Firefox, right-click the link and choose **Save Link As…**; a plain click makes Firefox try to
install the file as a Firefox add-on.

Releases from v0.2.0 on are for Zotero 10; v0.1.1 is the last release for Zotero 9.

To check a download, take `paper-reconciler-<version>.xpi` and its `.sha256` file from the same
release into one folder and run `sha256sum -c paper-reconciler-<version>.xpi.sha256` there.
`paper-reconciler.xpi` is the same file under a fixed name.

### Build it from source

You need Node.js (CI builds with Node 22 and 24), `zip` and `sha256sum`.

```bash
npm run package:xpi
```

This writes four files to `dist/`:

| file | what it is |
| --- | --- |
| `paper-reconciler-<version>.xpi` | the plugin, built from `plugin/` |
| `paper-reconciler.xpi` | the same file under a fixed name, for the latest-release download link |
| `paper-reconciler-<version>.xpi.sha256` | its checksum |
| `update.json` | the manifest Zotero reads to update the plugin |

To check the built file rather than the source, run the artefact check. It confirms that the
required files are inside the XPI, that nothing from `tests/` leaked in, that the checksum and the
update manifest match, and that `paper-reconciler.xpi` is the same file:

```bash
bash scripts/verify-xpi.sh
```

The build script is `scripts/package-xpi.sh` and the check is `scripts/verify-xpi.sh`.

## 2. Install it in Zotero

Open **Tools → Plugins**.

![The Zotero Tools menu with Plugins highlighted](images/setup-tools-plugins.png)

In the Plugins Manager, open the gear menu and choose **Install Plugin From File…**, then pick the
`.xpi` you downloaded or built.

![The Plugins Manager's gear menu with Install Plugin From File highlighted](images/setup-install-from-file.png)

Paper Reconciler is then listed under **Enabled**.

![Paper Reconciler listed as an enabled plugin](images/setup-plugin-enabled.png)

The plugin's commands are in the item context menu: right-click any record and open
**Paper Reconciler**. The [usage guide](usage.md) walks through each one.

## 3. Find its settings

Open **Edit → Settings** (**Zotero → Settings** on macOS) and choose **Paper Reconciler** at the
bottom of the list.

![The Edit menu with Settings highlighted](images/setup-edit-settings.png)

![The Paper Reconciler settings pane](images/setup-settings-pane.png)

The defaults suit most libraries. Every setting below is declared in `plugin/prefs.js`, shown by
`plugin/preferences.xhtml`, and read by `plugin/bootstrap.js` when a command runs. A change
applies from the next scan.

### Duplicate detection

Two records are offered as duplicates when the signals they share add up to the threshold. Each
weight is what one matching signal adds.

| setting | default | what it does |
| --- | --- | --- |
| Duplicate threshold | 10 | the score a pair must reach to be grouped |
| DOI score weight | 10 | a shared DOI groups two records on its own |
| arXiv score weight | 9 | a shared arXiv id |
| Title score weight | 6 | a matching title, which cannot group records on its own |
| Year score weight | 2 | a matching year |
| Abstract score weight | 10 | a shared abstract long enough to tell papers apart |
| Duplicate bucket cap | 500 | a group of records sharing one value is skipped, not compared, once it is larger than this |

A group is offered as a merge only when nothing in it contradicts the identifier it shares. When a
record's own link names a different work than its DOI, the group is reported instead, under "A
record's own link names another work".

### Merging

| setting | default | what it does |
| --- | --- | --- |
| Kept record | Latest Correct Version | which record of a duplicate group a merge keeps. The others go to the Trash, and their tags, collections, notes, attachments and the fields the kept record lacks are carried onto it |

Latest Correct Version checks each record against Crossref or DataCite; without a DOI, or when
they cannot be reached, it keeps the published record, then the most recently added. A record
carrying an identifier found on more records than one work can have is never kept.

### OpenAlex

Both keys are optional and are stored in your Zotero profile.

| setting | default | what it does |
| --- | --- | --- |
| OpenAlex API key | blank | sent with OpenAlex lookups; without one the lookups still run, keyless |
| USPTO API key (patents) | blank | with one, patents are looked up at USPTO; without one they go through OpenAlex like any other record |
| Show replacement metadata actions by default | off | also propose replacing values a record already has, not only filling blanks. They are still previewed first |

### Scan limits

| setting | default | what it does |
| --- | --- | --- |
| Request timeout (ms) | 10000 | how long one lookup may take |
| Attachment text timeout (ms) | 5000 | how long reading one PDF's indexed text may take |
| Scan batch size | 500 | how many records a library scan loads at a time |
| UI yield interval | 10 | how often a scan pauses so Zotero stays responsive |
| Findings listed per rule | 5000 | the most findings each rule lists in the preview |
| Actions listed per rule | 5000 | the most changes each rule lists in the preview |
| Simultaneous arXiv requests | 1 | how many arXiv lookups run at once |

The two preview caps apply to **each rule separately**, so a rule that fires on every record
cannot crowd out the rest. A rule with more than the cap lists its first rows and says how many
it found. Measured on a library of 184,802 records at these defaults, every one of its 1,236 merge
offers was listed.

## Next

Read the [usage guide](usage.md) for what each command does and what its preview looks like.

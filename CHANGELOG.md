# Changelog

## Unreleased

## 0.49.0 - 2026-12-30

- See [Windows downloads and upgrade notes](RELEASE_NOTES_0.49.0.md).
- Refresh migration space estimates after source changes while preserving independent confirmation checks.
- Fix native B42 world ZIP round trips by detecting the two dictionary dumps, disclosing skipped files and preserving the binary dictionary. Offer complete archival exports separately.
- Keep the launcher usable when preference storage fails, serialize version registration and bind migration confirmation to its original source, destination and plan.
- Protect Unicode world names, identify interrupted save switches, verify new copies before rotating old ones and show exit backup coverage per world.
- Restore Ctrl+K, add direct maintenance navigation and library filters, improve radar contrast and reduce large MOD workbench redraws.
- Make Workshop retries cancellable, enforce the download tracking deadline and surface same-package dependency cycles before installation.
- Add a current-library interruption overview, low-space reminders, cancellable backup statistics and local diagnostic summaries. Warn about a possible first-launch MOD list reset on 42.23.
- See [local regression results](docs/qa/QA_049_REMEDIATION.md).

## 0.49.0-preview.1 - 2026-12-29

- Require matching save directory identities for whole-world replacement and validate the exact target before undoing a switch.
- Recover interrupted managed MOD, ZombieBuddy and thin maintenance operations with independent local evidence and explicit confirmation.
- Add optional exit backups with verified per-world retention, single-world ZIP import to a new copy, and a backup space view with guarded recycling.
- Reuse the worker pool within one inspection, bound concurrent discovery, and retain independent launch rechecks.
- Add Nexus personal key management and cancellable account revalidation. Keep application SSO disabled pending approval.
- See [Windows preview verification](docs/qa/QA_049_PREVIEW.md).

## 0.48.0 - 2026-12-25

- Add skippable first-run guidance with four routes, Steam detection, library selection and explicit save protection preferences. Returning users can reopen the guide from Help.
- Reorganize the help topics and MOD download workspace. Show the active environment in the sidebar and allow failed environment checks to be retried.
- Include project and third-party notices in both Windows distributions and verify their contents alongside the app archive.
- Consolidate the local preview milestones since the public 0.9.3 release. See [Windows release notes](RELEASE_NOTES_0.48.0.md).

## 0.47.0-preview.1 - 2026-12-25

This local preview combines nine milestones since 0.38.

- 0.39 records single-player entry, save and reload evidence and supports offline session replay.
- 0.40 verifies backup payloads, identifies interrupted writes and recovers snapshots whose publication left a verifiable proof.
- 0.41 stores field observations and compares configuration and world file evidence across eligible 42.23 sessions.
- 0.42 schedules concurrent MOD catalog work on the bounded reader pool and reports guard phase durations.
- 0.43 adds per-project Workshop impact review, snapshot comparison, capture and recovery into a separate version.
- 0.44 evaluates recursive repair alternatives and shows the required dependency chain before applying a choice.
- 0.45 inspects downloaded Nexus packages and keeps project, file and digest evidence through updates and rollback.
- 0.46 prepares dependency-aware conflict trials and records user observations on trial copies.
- 0.47 checks historical Workshop aliases and indirect dependencies across registered versions and explains gaps before opening Steam.

## 0.39.0-preview.1 - 2026-12-25

- Added session evidence and offline replay for single-player acceptance testing.

## 0.38.0-preview.1 - 2026-12-25

- Recheck the downloaded file identity after the final idle check. Add Windows signature inspection, opt-in verification against a pinned signer, and public and offline upgrade rehearsals.

## 0.37.0-preview.1 - 2026-12-25

- Export a single world to a new ZIP with streamed compression, readback checks and source revalidation. Test full backup recovery across independent volumes.
- Reposition the desktop overlay after display changes and account for negative work area origins and Windows rounding.

## 0.36.0-preview.1 - 2026-12-25

- Validate the optional approved Nexus application identifier at build time. Pause affected transfers on authorization loss and retry eligible official mirrors before transfer begins.

## 0.35.0-preview.1 - 2026-12-25

- Show conflicting map cell headers, match animation channel names during manual analysis, and group storage warnings by load order and prior-session evidence.

## 0.34.0-preview.1 - 2026-12-25

- Distribute small verification batches across available workers, show file counts and allow cancellation during an inspection. Stop polling hidden history views and minimize after a monitored launch in software rendering mode.

## 0.33.0-preview.1 - 2026-12-24

- Balance baseline reads across four to eight workers, group files by size and report directory, file-open, read and hashing costs separately. Reuse verified game archive digests within one inspection and read only the ZIP entries needed for version evidence.
- Reject a guard inspection after 120 seconds without progress. Invalidate late results and wait for outstanding operations to settle before starting another exclusive task.
- Track consecutive VRAM pressure, recoveries and peak use after world entry. Sample small cards sooner and coalesce steady session writes.

## 0.32.0-preview.1 - 2026-12-24

- Locate the Steam client directly for frozen launches. Wait for Steam before the final verification and repeat verification if another login wait occurs before dispatch.
- Share script parsing within one inspection, validate effective metadata against discovery and hash large batches of additional catalog files in workers. Each full inspection still reads the baseline files again.
- Add an optional 4 GiB graphics preset for frozen 42.23 and an independent software rendering switch for the launcher. Record low VRAM headroom in sessions and show recent pressure in the optional overlay.

## 0.31.0-preview.1 - 2026-12-24

- Verify large full-copy manifests in four worker threads during desktop launch checks. Reopen verified MOD files for catalog analysis and require an exact identity match within the same inspection.
- Keep the regular verification path for small manifests and for workers that fail to start. Stop an active inspection on a malformed batch, worker failure or 120 seconds without read progress.
- Report worker counts in the integrity and MOD catalog reports. Verify the worker entry in release archives.

## 0.30.0-preview.1 - 2026-12-24

- Limit frozen single-player MOD discovery to the selected cache with the game's `-modfolders mods` option. Keep Steam authentication and leave Steam original and explicit network arguments unchanged. Checking a server list alone does not switch the client to multiplayer.
- Sample active MOD directories at the menu and on world entry when continuing a world. Stop automatic continuation if the menu reports external directories. Show observed Workshop and local Lua call sites separately in session history.
- Reuse the current inspection's catalog and game file list for overlap analysis. Limit parallel directory enumeration and keep a fresh integrity pass before launch.

## 0.29.0-preview.1 - 2026-12-23

- Export one single-player world with its game, frozen MODs, supported settings, heap and integrity manifests to a private `.pzbackup` file. Restore into a new version with file-by-file verification and no automatic launch.
- Keep native loader and managed Java component files separate from the active installation. Leave account credentials and plugin approval records behind.
- Reuse matching verified MOD digests inside one launch inspection. Recheck file identity and permissions, then start fresh for the final launch check.

## 0.28.0-preview.1 - 2026-12-23

- Bind temporary Nexus approval to the selected file. Show expiration, handle wrong or expired links, and reuse failed or paused tasks after fresh approval.
- Cover offline account, authorization and ZIP flows with fixtures. The registered application ID remains unset. This change ships with 0.29.


## 0.27.0-preview.1 - 2026-12-23

- Show launch check phases and elapsed time while inspecting, rechecking and dispatching. Keep a full integrity and compatibility check on both passes.
- Match B42 map logs to the selected world, game build and MOD order before listing possible same-cell map providers. Keep these observations outside the configuration verdict.
- Group repeated MOD storage ID warnings by exact inventory ID in new sessions. Separate selected, inventory-only and unmatched records without storing raw log lines.

## 0.26.0-preview.1 - 2026-12-23

- Show optional whole-card NVIDIA memory readings in preflight and sample during tracked sessions. Keep the latest reading, sampled peak and count. Missing or fluctuating readings never block launch.
- Preview, back up, apply and restore three existing texture settings on managed full or deduplicated versions. Reject stale edits, running games and shared options files.
- Keep session history from previous versions readable. Cover the graphics workflow and monitored launch requests with isolated desktop fixtures.

## 0.25.0-preview.1 - 2026-12-22

- Shorten large frozen library checks with eight concurrent readers, bounded buffers and deterministic findings. Keep full SHA-256 checks on every run.
- Track each B42 load, the observed MOD order, selected world, player entry and save signals. Surface Crossed audio failures and separate compatibility warnings from JVM failures.
- Warn during preflight for saves using Crossed with `-nosound`. Keep unsuccessful automatic resumes out of the successful-session comparison.
- Retain the selected save through guard navigation and empty or failed scans. Match new backups, snapshots and bindings to the save directory identity. Earlier records remain accessible through the save center and full snapshot history.
- Refresh the local status of the current Workshop requirement when retrying nested lookups.

## 0.24.0-preview.1 - 2026-12-22

- Put world selection, save location, environment changes, latest backups and MOD availability at the top of the dashboard.
- Check the selected world's effective local MOD IDs without switching the active installation. Route repairs to that world and require a new selection if its save directory was replaced.

## 0.23.0-preview.1 - 2026-12-22

- Inspect Steam Workshop requirements on demand, including local status, nested items and circular links.
- Compare installed Workshop manifests with public files in optional batches. Preserve results on interruption and distinguish unknown versions from matching files.
- Filter downloads by source, status and search terms. Show transfer rate, estimate time remaining and review eligible GitHub retries before requeuing.

## 0.22.0-preview.3 - 2026-12-22

- Preserve known B42 MOD preferences, the Project Crossed restart marker and the selected world's single-player Skill Recovery Journal data in new snapshots and trials.
- Test that neighboring worlds, other game modes, multiplayer and unrelated plugin files stay outside the archive.

## 0.22.0-preview.2 - 2026-12-22

- Add warm paper and deep ocean window themes with palette previews, persistent selection and distinct status colors. Retain the existing dark, light and system choices.
- Test narrow-window layout and sample text contrast in seven workspaces in the packaged renderer.

## 0.22.0-preview.1 - 2026-12-22

- Include the 0.21 single-player world snapshots, multi-generation history, verified restore to a new full version and independent trial copies. Trial sessions require explicit launch confirmation.
- Check missing, damaged and dependent mods from a save, the default list or a single Mod ID. Preview repairs from same-build copies and snapshots, with optional local Workshop and ZIP sources.
- Back up and validate batch repairs, undo the latest batch and recover interrupted transactions before launch. Keep subscriptions and save load orders unchanged.

## 0.20.0-preview.2 - 2026-12-21

- Choose a managed world from the dashboard, back it up, bind its environment and continue through the launch guard. Keep ordinary launch separate and reject shared game directories or leftover menu scripts for direct resume.
- Edit the load order in a two-pane workbench with draft history, dependency checks, source comparison and a fresh preview before writing. Preserve drafts when the original loadout changes.
- Browse public Workshop pages, verify projects over the same anonymous connection and review cross-version references before opening an item in Steam.
- Manage components and per-version Java heap settings from the launcher. Add guided setup, targeted maintenance links and isolated regression fixtures.

## 0.15.1-preview.1 - 2026-12-21

- Open a Workshop item in Steam and track changes locally for up to ten minutes. Recheck on focus or on demand without repeating public requests or scanning saves.
- Show local subscribe and unsubscribe times, client account matches and installation status separately. Keep Steam account identifiers out of the renderer and distinguish cached evidence from online confirmation.
- Check that tracker refresh, stop, missing files, account changes, log rotation and multiple libraries leave unrelated items untouched.

## 0.15.0-preview.1 - 2026-12-20

- Select an older world across the save center, MOD editor, compatibility analysis, profiles and launch guard. Reorder enabled IDs with the mouse or keyboard and scope undo to the selected file.
- Show local Workshop evidence separately from account state. Find dependency candidates, select bundled dependencies and check managed sources in batches. Include the Nexus SSO client, disabled until an approved application identifier is configured.
- Create independent copies of thin installations, rebind moved base versions and block archival when dependencies are unresolved.
- Check whether missing game files can be restored incrementally. Verify the donor against the original manifest, preserve existing files and recover interrupted writes.

## 0.14.0-preview.1 - 2026-12-20

- Manage ZombieBuddy independently for each full or deduplicated Build 42 installation. Install from the current cache, a local Workshop item, the verified offline library or the author's pinned GitHub files without changing subscriptions.
- Support 2.3.4 and 2.3.3 on Windows x64, including explicit adoption, update, downgrade, repair and removal. Keep activation opt-in and preserve replaced files on uninstall.
- Back up files before replacing them and roll back failed installations. Check the managed MOD tree at launch and show verified native files separately in integrity reports.

## 0.13.0-preview.2 - 2026-12-20

- Install the verified ZombieBuddy 2.3.4 Windows x64 JAR and native loader from a managed MOD cache. Keep activation opt-in and recheck both files at launch.
- Track the installed files per version, preserve replacements during removal and exclude managed native files from new full or deduplicated copies.
- Detect menu arrival from ZombieBuddy's Lua message. Restore the timer window's topmost state and support a secondary display with single-screen fallback. Exclusive fullscreen can still obscure desktop windows.
- Pass JVM options directly to the game launcher so Java helpers do not inherit agents. Distinguish Viewpoint's collector probe failure, texture compression prompt and video memory warnings in session diagnostics.

## 0.13.0-preview.1 - 2026-12-20

- Added a task center with local history, migration and download controls, phase progress, transfer rates and estimated time remaining.
- Revalidate source and staging data after pauses. Interrupted migrations can reuse verified static files after a fresh review. Retrying preserves current save protection preferences.
- Added light, dark and system themes, compact layout and motion controls.
- Added optional stable release checks, verified downloads with an idle timeout and explicit confirmation before installation.
- Added opt-in guarded quick launch, a desktop session timer and per-version Java Agent management, including local ZombieBuddy JAR discovery. No native loader installation.

## 0.12.0-preview.1 - 2026-12-20

- Added offline server INI and static sandbox editing, ordered loadouts, local port and firewall checks, protected backups and interrupted-write recovery.
- Added signed .pzshare v2 configuration exchange, per-key trust, game and MOD fingerprint comparisons, map ordering, profile copies and reversible server synchronization.
- Added deduplicated migration, in-place conversion and detachment, SHA-256 object audits, affected-version tracing and confirmed reclamation.
- Blocked migration from quarantined or redirected sources, discarded stale metadata paths and guarded activation during incomplete storage changes.
- Added packaged Windows tests for the new screens, OS-protected signing keys and hard-link permission handling.

## 0.11.0-preview.2 - 2026-12-20

- Verified Steam Workshop project ownership and indexed installed MODs across local libraries. A scoped migration preview follows the selected project and rechecks its source before copying.
- Added public Nexus Mods search and file listings, temporary API authorization for local previews, user-confirmed NXM grants and downloads of eligible ZIP files.
- Distinguished vanilla Lua dependency warnings from script errors after an offline tutorial session. Added isolated JVM startup failure, abnormal exit and historical crash replay checks.
- Added opt-in public download and packaged interface smoke tests.

## 0.11.0-preview.1 - 2026-12-20

- Routed launch actions through scoped preflight checks with explicit risk acknowledgement, reviewed loadout repairs, guarded undo and revalidation after Steam startup.
- Added session history, menu and world log evidence, exit classification, JVM crash correlation and a comparison with the last normal session in the same scope.
- Added public GitHub Release ZIP downloads, local imports, Steam Workshop installation checks and links to the official Steam and Nexus pages.
- Added previewed installs, updates, rollback and removal for full managed copies. Interrupted package operations block launch and further MOD transactions until reviewed.
- Extended isolated and packaged tests with download interruption, failed ledger writes, in-use MODs and installer UI coverage.

## 0.10.0-preview.1 - 2026-12-20

- Added a save center with per-world snapshots, migration history, restore previews, copy recovery and protected whole-world replacement for managed frozen versions.
- Added selective imports of installed MODs with source verification, dependency checks, a transaction journal, integrity baseline updates and guarded rollback.
- Removed reuse of completed quick migration plans to prevent immediately created thin versions from missing newly enabled dependencies.
- Added isolated tests of recovery, interruption and the packaged Electron workflows.

## 0.9.3 - 2026-12-20

- Distinguished the B42 MOD sources the game can discover from legacy inventory entries. Preserved common-only MODs, version selection and genuine duplicate safeguards.
- Fixed Workshop ID inference for save profiles, preserved explicit server lists and rejected outdated sources when applying a preview.
- Added separate log diagnostics for building ID differences, duplicate rooms and invalid map references. These findings do not affect the selected configuration's compatibility verdict.

## 0.9.2 - 2026-12-19

- Restricted Windows packages to production entry points and assets. Removed three game class files and test scripts inadvertently bundled in 0.9.1.
- Added a build-time ASAR check and verified both Windows installers against the packaged application before writing checksums.
- Separated release versions and local test outputs, and made the help screen follow the application version.
- Made the terminal drawer click-only: pointer hover no longer opens or closes it, while the launcher button, close button and Escape provide explicit symmetric control.
- Made MOD Center summary cards actionable, added live filter counts, one-click search clearing and keyboard list navigation.
- Added per-MOD verdict guidance and a compact evidence map for version layers, dependencies, executable code and file coverage.
- Expanded visual interaction coverage for keyboard selection and summary-driven MOD filtering.

## 0.9.1 - 2026-11-28

- Added a workspace-aware visual system with distinct accent colors, ambient depth, page transitions and clearer interactive states across all primary views.
- Added a searchable `Ctrl+K` quick-navigation palette with keyboard focus containment and safe, navigation-only commands.
- Added a persistent motion preference that preserves status feedback while disabling non-essential movement and respects the operating system reduced-motion setting.
- Added automated 1440×900 visual smoke captures for the six primary workspaces and the command palette.
- Reworked the version radar into an inspect-first workspace with a bounded plot, explicit legend, selected-version details and a deliberate switch action.
- Added report decision guidance, reading order, severity icons and clearer evidence expansion for integrity and compatibility results.
- Added a three-stage migration progress model, live readiness states, an execution plan and a clearer final confirmation surface.
- Expanded visual smoke coverage to verify radar selection, ready migration previews and both analysis report types.

## 0.9.0-preview - 2026-11-27

- Added evidence-bounded Lua analysis for `require`, event subscriptions, global writes and keyed registrations without executing MOD code.
- Added Project Zomboid script parsing by `module + complete definition header`, including a cross-path global entity index, identical-definition recognition and composable model/XUI evidence.
- Added an automatic previous-version baseline that compares base-game script definitions, MOD same-path targets and the exact game Java classes referenced by active MOD JARs.
- Kept version-update differences evidence-safe: exact old-base copies and removed referenced classes can warn, while byte changes without breaking evidence remain `待验证`.
- Added complete/partial coverage, persisted SHA-256 report identities and plain-language update-impact cards to Compatibility Analysis.

- Added bounded, non-executing JAR analysis for Class definitions, SHA-256 identities, Java class versions, Project Zomboid API references, native methods and Mixin static traces.
- Added game-bundled Java runtime detection and effective multi-release JAR version checks without treating inactive versioned entries as runtime failures.
- Added cross-MOD Java class ownership comparison that separates identical bundled classes from same-name classes with different bytecode.
- Added Java/JAR evidence cards to MOD Center and explicit complete/partial coverage in compatibility reports.
- Added a safe MOD loadout planner for explicit save and server contexts with local draft toggles, dependency completion and deterministic topological ordering.
- Added revalidated, token-bound loadout previews that block missing dependencies, duplicate IDs, active incompatibilities, order cycles, unusable B42 layers, invalid version ranges, incomplete evidence, unverified game identity and stale source files.
- Added atomic save/server list updates with crash-safe receipts, hash-guarded one-step undo and no MOD file deletion, download or execution.
- Added a dedicated browse-by-default MOD Center backed by a fresh unified-catalog rebuild for the active Steam or frozen version.
- Added search and evidence filters for active, inactive, problematic, binary-bearing, Workshop and local MODs.
- Added per-MOD B42 layer resolution, dependency and reverse-dependency views, installed incompatibility evidence, file-kind counts and content digests.
- Kept MOD Center IPC payloads bounded to summary evidence instead of transferring every scanned file to the renderer.
- Added version-bound MOD profiles for saves and server configurations, including ordered Mod IDs, Workshop IDs and catalog evidence.
- Added compare-before-write previews with missing-install, game-identity and context-format blockers plus explicit enable, disable and order differences.
- Added digest-verified `.pzprofile` import/export with local save paths removed from exported files.
- Added atomic profile application, crash-safe `Prepared`/`Applied` receipts and hash-guarded one-step undo that refuses to overwrite later user changes.
- Added a rebuildable MOD catalog containing Workshop/Mod IDs, B42 effective layers, dependency indexes, per-file SHA-256 evidence and explicit JAR/Class/native-binary inventories.
- Added catalog completeness boundaries for unresolved variants, missing Mod IDs, unreadable or changing files, and safely skipped directory links.
- Connected the catalog digest, coverage and binary counts to compatibility reports and the maintenance UI.
- Added deterministic catalog tests, including same-size/same-mtime content replacement and directory-link escape protection, plus a real-directory read-only scanner.
- Prevented version activation from rewriting another manager library when multiple libraries are registered.
- Made external imported versions read-only during activation and confined their runtime reports, backups and manifests to the imported version directory.
- Added a shared atomic JSON writer with unchanged-content detection, serialized concurrent writes, rollback recovery and legacy-pointer backups.
- Enforced lexical and real-path ownership checks so directory links cannot redirect managed writes outside the selected library.
- Revalidated the manager root immediately before migration and activated committed versions by absolute path to avoid cross-library name collisions.
- Routed shared-package status updates through the same managed-version ownership checks.
- Added safety, multi-library activation and external-import regression coverage plus a documented write-safety matrix.

## 0.8.0-preview - 2026-11-24

- Added the `.pzshare` v1 workflow for creating, inspecting and installing auditable shared version manifests without embedding game, MOD, save or account data.
- Added strict schema validation, canonical SHA-256 package digests, per-MOD directory fingerprints and exact reconstruction matching for game identity, Workshop IDs, Mod IDs and load order.
- Added post-install verification and a fail-closed quarantine state that prevents mismatched shared versions from being activated or launched.
- Added read-only integrity checks for shared-package operations so inspecting a package never starts Steam file validation.
- Separated Integrity and Compatibility workspaces with clearer evidence levels and plain-language reports.
- Unified Steam, managed and imported versions in the global version registry and kept Steam visually consistent with frozen versions.
- Added automated shared-package format, fingerprint, matching and end-to-end round-trip tests.

## 0.7.1-preview - 2026-11-23

- Allowed Quick Thin Version creation when a save or server context references already-missing Mod IDs; the analysis report keeps the missing evidence while the migration links every currently installed MOD.
- Corrected thin-version effective MOD counts to use materialized Mod IDs instead of the stale requested list.
- Displayed the real referenced game path, independent cache and backup path in thin-version details.
- Replaced the Help placeholders with six complete in-app tutorials covering first run, switching, migration, B42 MOD analysis and recovery.
- Added a practical full-copy and quick-migration test guide.
- Revalidated both a Full Copy and a Thin Reference against Project Zomboid 42.22.2 / revision `3d39148846`; both reached the main menu and exited normally.

## 0.7.0-preview - 2026-11-20

- Replaced cached text version detection with binary identity parsing for B42 version, revision and `Core.jar` SHA-256 evidence.
- Added the B42 MOD layout resolver, Workshop/Mod ID database, dependency graph, missing/circular dependency checks and semantic file-overlap analysis.
- Added save and server configuration comparison with blocker, warning, unknown and pass evidence levels.
- Added Quick Thin Versions: reuse an immutable frozen game, independently copy mutable cache data and materialize active MODs with NTFS hard links.
- Added ASCII technical directory IDs while preserving Unicode display names, avoiding Project Zomboid `-cachedir` path corruption.
- Added base-version, missing-reference and wrong-hard-link health checks, plus early launch survival verification with PID evidence.
- Added cross-volume copy fallback estimates and explicit blocking for obsolete junction-based or non-ASCII thin versions.
- Added repeatable migration and destructive regression harnesses covering dependency loss, wrong links, cache isolation and repeated launches.
- Verified the final profile against Project Zomboid 42.22.2 in the real game UI, including a populated in-game MOD list.

## 0.6.3-preview - 2026-11-11

- Fixed long current-version names overflowing into the console radar at non-maximized window sizes.
- Made the current-version name use the same click-to-reveal behavior as version-list names.
- Removed the duplicate MOD list, backup and operation-log shortcuts from the bottom of the console.
- Changed the Effective Mods metric into an in-app drawer instead of opening a system folder.
- Added native scanning of Steam and frozen MOD directories with human-readable names parsed from `mod.info`.
- Kept Workshop IDs and MOD IDs as secondary metadata in the MOD drawer.
- Renamed Recent Backup to Backup Information and transferred the backup-folder action to that metric card.

## 0.6.2-preview - 2026-11-11

- Simplified Version Management into a user-selectable radar or single-column list view.
- Removed explanatory blocks from the full radar and changed it to a centered square canvas.
- Extended the radar sweep to the outer boundary.
- Added a persistent Settings toggle for radar versus list mode.
- Changed version cards to one version per row and moved Workshop, MOD and time metadata into hover details.
- Made healthy cards open Version Details on click; unhealthy versions are grey and non-interactive.
- Added 24-character version-name truncation with click-to-reveal and outside-click dismissal.
- Made Version Details work for any selected Steam or frozen version, not only the active version.

## 0.6.1-preview - 2026-11-10

- Fixed legacy frozen versions disappearing when `freeze.json` contains a UTF-8 BOM.
- Unified Steam original and frozen versions under one current-version state.
- Added user-defined version names as the primary title throughout the application.
- Added compact and full relative version radars with hover details and double-click switching.
- Added current-version Mods, Saves, backup and log shortcuts to the console.
- Renamed Environment Details and Summary to Version Details and Summary.

## 0.6.0-preview - 2026-11-10

- Added native Steam AppID 108600 discovery.
- Added safe full-copy migration from Steam or frozen sources.
- Added experimental hard-link reuse for frozen sources with copy fallback.
- Added SHA-256 manifests, native launch and integrity verification.
- Added first-run save-snapshot guidance and pre-migration mutable-data backups.
- Rebuilt the desktop interface around Console, Version Management, Maintenance, Help and Settings.

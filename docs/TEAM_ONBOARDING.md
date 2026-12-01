# Set up a ProductPipeline teammate

A maintainer uses the shared GitHub repository and the brain on `main`. Choose the [Codex Cloud setup](#codex-cloud-maintainer-setup) to develop from a browser, or follow the local installation steps below. Both use the same source, tests and changelog.

## Codex Cloud maintainer setup

1. **Connect the shared repository.** Sign in to your own ChatGPT account. Choose **Work in → Cloud → Select environment → Create environment**. Connect the GitHub account with write access and select `chrisbachmaxwell/product-pipeline`. If your workspace manages environments centrally, select the published environment for this repository or ask its administrator to make one available. [OpenAI cloud environment setup](https://learn.chatgpt.com/docs/environments/cloud-environments#create-and-publish-an-environment)
2. **Prepare the development tools.** Give the setup agent the prompt below. Review the test and build results and choose **Publish** to save the development environment for future tasks. GitHub merges to `main` release code to Railway.

   > Use this repository’s lockfile and CI workflow. Select Node 20.19 or later within Node 20. Run `npm ci`, `npx tsc --noEmit`, `npx vitest run --exclude 'src/credential-admin/**'`, and `npm run build`. Report the actual results. Use fixture data and keep production credentials out of this setup.

3. **Start a fresh task in the published environment.** Paste the prompt below. The repo's root `AGENTS.md` directs agents to the project brain. Record decisions other maintainers need in the same PR as the work. [Brain maintenance protocol](../PROJECT_BRAIN.md#12-agent-handoff-and-update-protocol)

   > Read AGENTS.md, the latest dated handoff in PROJECT_BRAIN.md and the newest PROJECT.md changelog entries. Compare the checkout with the current GitHub main commit. Identify an open item, the evidence for it, and the next safe check. Keep this first task read-only.

4. **Verify your operational access.** In a fresh cloud task with Browser Use, open the Used Camera Gear Shopify admin. If **Desktop → Take over** is available, enter your own login and MFA directly there, open **Apps → ProductPipeline → Issues**, then return control for a read-only diagnosis. Keep the authenticated session in your task. If these controls are unavailable, use your own browser for the observation and give the task a redacted summary. In eBay Seller Hub verify the delegated seller view. In Railway accept the project invitation and verify that you can see the production service and its deployment commit. Compare that commit with `buildCommit` on the public health endpoint. [Cloud browser controls](https://learn.chatgpt.com/docs/browser#use-the-cloud-browser-or-computer) · [ProductPipeline health](https://ebay-sync-app-production.up.railway.app/health)

For routine work, start a task from current `main`, run the checks, and open a pull request to the same repository. Credentials used by the running application stay in the production service. Maintenance of those credentials follows the [activation runbook](ACTIVATION_RUNBOOK.md) and the [Shopify rotation runbook](SHOPIFY_CREDENTIAL_ROTATION.md).

## 1. Owner — choose how they will contribute

The [ProductPipeline repository](https://github.com/chrisbachmaxwell/product-pipeline) is public and owned by a personal GitHub account. Anyone can read it. Choose the contribution path that matches the teammate's role.

| Role | What the owner and teammate do |
| --- | --- |
| Develop and propose changes for an existing maintainer to merge | The teammate signs in to GitHub and clicks **Fork** on the repository. They push a feature branch to their fork and open a PR targeting `chrisbachmaxwell/product-pipeline:main`. This needs no repository invitation. |
| Maintain the shared repository and push team branches | Ask for their exact GitHub username. Open the repository’s **Settings → Collaborators → Add people**, select their account and send the invitation. They accept it while signed in to their own account. On a personal repository, collaborator access includes write permission. [GitHub invitation instructions](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/repository-access-and-collaboration/inviting-collaborators-to-a-personal-repository) |

Agree on who will merge releases. This project deploys `main` to Railway. The repository's workflows can also merge eligible same-repository PRs after CI. For a teammate whose first assignment ends at review, a fork gives them that boundary. [Project merge policy](AUTOMERGE_POLICY.md)

## 2. Teammate — prepare the computer

1. Sign in to Codex with your own account. Sign in to GitHub with the username your teammate invited, or the one that owns your fork. Use your own two-factor authentication.
2. Install Git, GitHub CLI (`gh`) and Node with npm. Match the Node 20 line used by CI and the Dockerfile. Use 20.19 or later within that line for Vite. With an existing Node version manager such as nvm, run `nvm install 20` and `nvm use 20`. The November 30 clean-clone check used Node 20.20.2 and npm 10.9.11. [Git](https://git-scm.com/downloads) · [GitHub CLI](https://cli.github.com/) · [Node.js downloads](https://nodejs.org/en/download)
3. In your terminal, verify the tools. If you already use GitHub CLI on this computer, check the active account with `gh auth status`. Otherwise run `gh auth login`, choose GitHub.com and HTTPS, and complete the browser sign-in. For HTTPS Git operations through that account, run `gh auth setup-git`.

```sh
git --version
gh --version
node --version
npm --version
gh repo view chrisbachmaxwell/product-pipeline --json nameWithOwner,defaultBranchRef,viewerPermission
```

For a direct collaborator, expect `WRITE` or higher. `READ` is sufficient for the fork workflow. A successful clone alone proves only public read access.

## 3. Teammate — clone the project

For direct collaboration, run these commands from the directory where you keep projects. The commands below use a POSIX shell, such as Terminal on macOS or a Linux/WSL shell.

```sh
git clone https://github.com/chrisbachmaxwell/product-pipeline.git
cd product-pipeline
git fetch origin main
git status --short --branch
git rev-parse HEAD origin/main
```

A fresh clone should have a clean working tree and the two SHAs should match. Check `git config user.name` and `git config user.email` before your first commit. If necessary, set both in this clone to your own name and GitHub-associated email or GitHub noreply address.

For the fork workflow, clone the same team URL as above, then use the following commands to keep `origin/main` pointing at the shared brain while sending your branches to your fork. Replace `YOUR-USERNAME` with your GitHub login.

```sh
git remote add fork https://github.com/YOUR-USERNAME/product-pipeline.git
git config remote.pushDefault fork
```

## 4. Teammate — prove the clone works without secrets

From the repository root, in a clean development shell, run:

```sh
npm ci
npx tsc --noEmit
npx vitest run --exclude 'src/credential-admin/**'
npm run build
```

TypeScript should exit successfully, Vitest should report passing tests, and the build should produce the server and web bundle in `dist/`. The first three commands reproduce the [GitHub PR checks](../.github/workflows/ci.yml). The excluded credential-administration suite has environment-specific checks. Use `npm test` separately when working on that area and record any failures by name. If the native `better-sqlite3` install fails, verify your Node version first, then check the platform build tools and Python needed by node-gyp.

For a quick local application check, run `npx vitest run src/server/routes/health.test.ts`. It serves a fixture on loopback. For frontend development, run `npm run dev:web -- --host 127.0.0.1` and open the local address Vite prints. Its API proxy expects a local backend on port 3456. A frontend-only session can display unavailable data. The full test suite supplies isolated fixtures for backend behavior. Local builds can change tracked `dist/` files. Inspect `git status --short` and stage only the outputs required for your task.

Leave production environment variables, credential databases, service-volume files, private evidence and ceremony configuration on their owning systems. A new installation needs no `.env` copied from a teammate. The regular server starts background tasks when configured, so running it with production settings is an operational action.

## 5. Teammate — open the project in Codex

Open the cloned **product-pipeline folder** as a local project in Codex, then start a new chat in that project. The checked-in file is named **`AGENTS.md`**, plural and uppercase. Codex loads repository instructions at session start and can load more specific instructions for a subdirectory. This project uses one root file. Your own Codex settings can stay personal. [OpenAI project instructions](https://developers.openai.com/codex/guides/agents-md/)

Paste this as a first task:

> Orient me to this clone of ProductPipeline. Read AGENTS.md and the brain sections it names, including the latest dated handoff in §16 and the newest PROJECT.md changelog entries. Report the repo, branch, local SHA versus origin/main, one open item, which system owns order import, the historical-order boundary, and where you would record a new decision. Use local files and Git for this orientation. Leave files and external systems untouched.

If the response describes Marketplace Connect as the current order importer, check the clone's branch and have the agent read the latest §16 snapshot. The August migration notes describe an earlier phase.

## 6. Both — complete the first real handoff

1. Choose one scoped issue and check existing PRs for the same fix. From a clean clone run `git fetch origin main`, then `git switch -c codex/short-task-name origin/main`.
2. Make the change and run the applicable checks. Update `PROJECT.md` under **Recent Changes**. For a change to shared facts, decisions, open work or a reusable lesson, update the relevant brain section **in the same PR**. [Brain maintenance protocol](../PROJECT_BRAIN.md#12-agent-handoff-and-update-protocol)
3. Review `git diff` and `git diff --cached`, stage the intended files and commit. Direct collaborators push with `git push -u origin HEAD`. Fork contributors use `git push -u fork HEAD`. On GitHub open a PR against the team's `main` with its scope, checks, evidence and next action. Follow the merge policy agreed with the owner.
4. After merge, the other person runs `git fetch origin main` and `git show origin/main:PROJECT_BRAIN.md` to confirm the shared change. In a clean clone on `main`, `git pull --ff-only origin main` brings it into the local files Codex reads. A fresh chat should be able to resume from them.

## Additional access by assignment

| Assignment | How the owner grants it | How the teammate verifies it |
| --- | --- | --- |
| Inspect a deployment | In the ProductPipeline Railway project's member settings, invite their Railway account as **Viewer**. Editor can deploy and change settings. Reserve it for an assigned deployment role. [Railway project roles](https://docs.railway.com/projects/project-members) | Open the correct project and production service and compare the deployment SHA to the public health response. |
| Inspect the embedded app in the merchant store | In the Used Camera Gear Shopify admin, go to **Settings → Users → Add users**, enter their email, assign a role with access to ProductPipeline and only the data the assignment requires, then save. Store plan and administrator permissions govern invitations. App-development or app-release access is a separate grant from the owner of the Shopify app organization. [Shopify user invitations](https://help.shopify.com/en/manual/your-account/users/invite-users) | Accept the invitation, select `usedcameragear.myshopify.com`, open **Apps → ProductPipeline** and view the assigned page. Use a page read for verification. |
| Inspect the seller account | The seller owner uses **My eBay → Account → Team Access**, enters their email and selects only the Seller Hub tasks needed. They accept from their own eBay account with two-factor authentication. [eBay Team Access](https://www.ebay.com/sellercenter/ebay-for-business/team-access) | Switch to the delegated seller in Seller Hub and verify the assigned view. Production API credentials belong to the application. |
| Exercise an approved integration test | Use the designated Shopify development store or eBay Sandbox identity for the task. The test owner supplies the exact test target and scope. Follow the project runbook before any Sandbox write. [eBay Sandbox](https://developer.ebay.com/develop/tools/sandbox) · [Project canary runbook](SANDBOX_LISTING_CANARY.md) | Verify the environment and target in the runbook's read-only preflight. Any later dispatch needs its own authorization. |
| Operate production or diagnose downstream POS | The responsible owner assigns the exact action and environment. Consult the relevant §15 runbook for custody of service secrets, account ownership and verification. Shopify order creation flows into Lightspeed. Lightspeed, Marketplace Connect, app releases, GitHub Actions secrets, and the app's AI/email service connections are separate administrative responsibilities. [Activation runbook](ACTIVATION_RUNBOOK.md) | Start with the authorized read-only evidence. A test order, publish, sync, ownership change or historical replay is never an onboarding check. |

Use named accounts for each service. Keep an internal record of which roles were granted and have each owner revoke them when the assignment ends. Keep member identities and access-bearing links out of the public project brain.

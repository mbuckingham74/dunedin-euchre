# Dunedin Euchre · UI/UX review and recommendations

DE-UX-REVIEW-01 · Prepared for Michael Buckingham · Independent review by Codex · 29 December 2026 UTC

## 1. Executive summary

Where are we meeting? Has everyone received an invitation? How many people should we expect? These are ordinary questions when planning a game, and the site has much of that information. Getting to a trustworthy answer currently depends on which screen the organizer opens and, sometimes, on noticing that the selected game has changed.

Five things deserve attention first.

1. **Some buttons do nothing, while others act immediately.** In Chrome, neither of the two ordinary ways to start creating a game opened the form. Clicking Delete on a disposable game removed it without the confirmation the page was written to show.
2. **A first-time organizer cannot save the first venue through the form.** A valid name and address produced an error page. Refreshing and trying again would leave the same obstacle. A saved venue is required to set up a new game.
3. **Trying the guest preview can change the headcount.** Selecting one person in the preview of a two-person invitation replaced their saved response. The organizer had asked to see what guests would see.
4. **A roster shortcut can switch tournaments.** Starting with a later game selected and opening Manage Roster loaded the earliest upcoming game. A phone correction could then be recorded against the wrong date.
5. **The site says invitations were delivered too soon.** In one simulated mailing it reported three delivered. The delivery screen subsequently showed one delivered, one bounced and one still awaiting confirmation. A fourth invitation had an uncertain outcome.

Repair these failures first. Then test a home screen with the administrator that opens on one clearly named tournament. Keep its date visible and put its invitations, replies and event-day list together. Keep the schedule, shared player directory and saved venues accessible across games. The guest’s existing ability to answer for individual household members is worth preserving. No application changes are part of this review.

## 2. Review scope, methodology and baseline

| Item | Basis |
| --- | --- |
| Baseline | Fetched canonical `main` from `mbuckingham74/dunedin-euchre` before review. Commit `09b905b88971c5ba9816b0f3d388f09c8d0bfd81`. |
| Isolation | Ran a clean archive of that commit on macOS with Node 22.24.0, lockfile dependencies, a fresh SQLite 3.53.2 database and temporary uploads. Express listened on loopback. No local application environment or participant database was imported. |
| Delivery | Intercepted provider send and activity calls in memory. A local test inbox exercised sign-in and the guest handoff. Test mode disabled both workers. Only synthetic households and provider outcomes were used. External map requests were blocked. |
| Browser | Playwright drove Chrome 159.0.8154.113 with the application's headers in force. Desktop was 1440 × 900 CSS pixels. Admin views were also inspected at 390 × 844 and Invite Delivery at 320 × 640. A separate, touch-emulated 390 × 844 guest session exercised the invitation. Checked screenshots, control behavior, keyboard focus, layout dimensions, response status and resulting fixture records. |
| Source and tests | Read the README, config example, security/deployment/backup boundaries, startup and session handling, migrations, routes, EJS, CSS, browser scripts, scheduling and delivery services, and applicable diagnostic instructions. All **116 tests passed** in isolation. These include route/service tests. They do not substitute for activating a control in a browser. |
| Evidence convention | **Browser** means an action performed by the reviewer on the local baseline. **Source** identifies behavior established by reading the baseline. **Fixture** identifies supplied state or a non-UI entry point. Predicted difficulty and proposed step counts are hypotheses for the administrator session. No administrator session has yet taken place. |

Started from no events and no venues. After reproducing the venue failure, supplied a single synthetic venue. After reproducing the schedule-button failure, opened the application's pre-opened scheduled form state and submitted the rendered form normally. Used the existing create handler to supply additional off-pattern, past and event-day records. These setup steps enabled downstream testing and do **not** count as successful ordinary creation journeys. Added people, edited and published the monthly event, sent invitations, saved replies and queued the reminder through the UI.

## 3. Current application and workflow inventory

| Responsibility | What exists and what was exercised |
| --- | --- |
| Access | The public landing page offers an email request to join. Admin sign-in asks for an approved address, gives a generic inbox message and opens the dashboard via a one-use emailed link. The local inbox flow worked. The page advertises a 15-minute window. Expired/used-link recovery and rate limiting were inspected in source. |
| Choose a game | Dashboard selects the earliest upcoming non-test event by date, falling back to the most recent past event. Another event is selected with a dropdown and Load. It combines When, Where, page visibility, RSVP snapshot, recent replies, roster, venues, recurring dates and quick actions. Reviewed both empty and populated states. |
| Schedule and publish | Events generates 12 upcoming fourth-Saturday slots and historical slots/gaps. Several records can share a date. Quick create supplies a title and 6–9 PM window. The full form accepts a different date, times, notes, venue and optional address for the event page (slug). A future event requested as published at creation was saved as draft. Editing a draft and checking Publish worked. |
| Maintain venues | Reusable name, address, optional image and address-derived map. New games require a saved venue. Existing games may retain older one-off details. Linked venues can supply current details, and stored event details serve as fallback. Selected the fixture venue and tried both create and update through the venue form. |
| Maintain the invitation list | Roster is an active directory. Manage Roster opens All Participants, mixing global membership and the chosen game's private links and replies. One address may represent several named people. Add, edit, deactivate, reactivate and permanent deletion are supported. Added a shared invitation from Edit Event and a single person from the mobile directory, then deactivated and reactivated that directory entry. Removal preserves response records, permanent deletion erases history. |
| Invite | Edit Event has Add To Roster, Add And Send Invite and send-to-one-or-two controls. Invite Preview selects a person and embeds their RSVP page. The bulk send targets **all active invitation records**, one message per address. Invite Delivery has per-address status and a targeted send for missing/issue rows. Exercised the bulk path, the two-address send, one issue-row resend and the empty-reminder case. Publishing and inviting are distinct operations. |
| Track delivery and reminders | SQLite records individual send attempts. Provider activity can later confirm delivery or identify a bounce. A manually queued reminder defaults to the previous day at 9 AM Eastern, using configurable scheduling settings. Eligibility requires a recorded message ID and excludes delivery issues by default. A prior RSVP does not disqualify someone. Verified three different provider outcomes plus an ambiguous send, an activity outage and a queue of two eligible addresses. |
| Answer or record an RSVP | A guest opens an event-specific personal invitation, selects who is coming, can add a note, and sees confirmation. The guest can update until the event starts. A signed-in organizer can record, correct or clear an RSVP, including after start. Tested a two-person split, persistence on reload, a phone-style override and the closed guest screen for a past game. |
| Read the event page | Publication enables an event-details page for an authorized guest or admin. A fresh guest session received 404 for the published page, then 200 after opening its personal invitation. Counts remained available with attendee names hidden on that page. The personal RSVP experience has its own roster. Older event-page slugs have redirect handling. |
| Prepare for the day and look back | Dashboard and the event invitee list give the expected headcount and comments. A configured automatic event-day summary includes names and notes for published non-test events, with a default 4 PM local schedule. Opened the day's event list, sent a summary **test** through the stub, reviewed past history, and inspected Stats with both future and test events present. No check-in or actual-attendance record was identified. |
| Maintain messages and practice | Notifications describes four message types, recipients and timing, and supports editing/restoring wording and admin-only test messages. Saved and restored reminder wording. Testing can create a standalone practice event, clone a real one, preview as a player, send a test invitation to a specified address and reset test replies. Created a standalone test event, cloned the monthly game, sent a single practice invitation through the stub and reset the practice replies. These are different destinations from the live reminder queue. |

The main implementation references are [admin routes](../routes/admin.js), [guest routes](../routes/public.js), [event calendar and clock](../services/events.js), [household counts](../services/party.js), [reminders](../services/reminders.js), [event-day summaries](../services/rsvp-summary.js) and [notification tests](../services/notification-tests.js).

## 4. Existing strengths to preserve

- **The guest can say exactly who is coming.** On a phone, choosing the second of two people gave a confirmation naming the attendee and explaining that the other person was marked as declining. The saved choice survived reload. Keep named choices, notes, autosave feedback, change handling and the event-start cutoff. [Guest view](../views/rsvp.ejs) · [Guest interaction](../public/js/rsvp.js)
- **The calendar and venues reduce repetitive work.** A fourth-Saturday suggestion, familiar time window and saved venue are good defaults. Keep custom dates, multiple games, editable times, venue snapshots and older links. [Schedule](../views/admin/events.ejs) · [Locations](../services/locations.js) · [Slug history](../services/public-slugs.js)
- **The application already distinguishes several important boundaries.** Keep the one-use admin sign-in, server-side request validation, event-scoped guest access, default hidden names on the event page, and audited organizer overrides. Keep separate decisions for publishing, sending invitations and queuing reminders. [Session and request handling](../server.js) · [Access rules](../middleware/auth.js) · [Admin actions](../routes/admin.js)
- **Delivery has durable evidence underneath the labels.** Keep per-attempt history, conservative handling of ambiguous sends, explicit rate-limit retries, recipient eligibility, timezone-aware workers, and the protection against requeuing an uncertain reminder. Keep practice and notification tests available for their intended purposes. [Delivery history](../services/email-delivery-history.js) · [Email adapter](../services/email.js) · [Reminders](../services/reminders.js)

## 5. Detailed usability findings

The IDs below also identify the proposed change and acceptance checks in section 11. Reproductions assume a disposable local environment with fake mail.

<a id="ux-01"></a>

### UX-01 · Ordinary buttons and confirmation prompts fail differently

**Browser · functional defect and error prevention.** From Dashboard, click **+ New Event**. The form remains hidden. With a saved venue, click **Create event** on an empty fourth-Saturday slot. The dialog stays closed. On a disposable event, click **Delete event** once. No dialog opened and the fixture record disappeared. The bulk invitation form also submitted with zero confirmation dialogs. In Stats, ascending attendance sort left a non-ascending list unchanged.

The browser reported a blocked inline event handler (`script-src-attr`). These controls use HTML click/submit attributes. A blocked click handler leaves a button inert, whereas a blocked submit handler allows the ordinary form submission to proceed. The app already has external listener patterns. A design that asks the organizer to trust a final confirmation must make that confirmation work with the delivered headers. [Server headers](../server.js) · [Dashboard](../views/admin/dashboard.ejs) · [Schedule](../views/admin/events.ejs) · [Bulk send](../views/admin/invite-preview.ejs) · [Admin script](../public/js/admin.js)

<a id="ux-02"></a>

### UX-02 · The saved-venue prerequisite is broken

**Browser · functional defect.** With no venues, open Locations, enter a valid name and address, leave the photo blank and save. The browser received HTTP 403 with “Invalid or missing CSRF token. Refresh the page and try again.” Zero venues were saved. Editing the name of a supplied venue through Update Location produced the same result. This blocks first setup and prevents maintaining existing venue details.

The forms use multipart encoding even without a photo. Request validation runs before the route's multipart parser can expose the form field. The route-test helper supplies a request header that native form submission does not. Keep request validation and upload checks when repairing the form submission. [Location forms](../views/admin/locations.ejs) · [Middleware order](../server.js) · [Location routes](../routes/admin.js) · [HTTP test helper](../test/app.test.js)

<a id="ux-03"></a>

### UX-03 · A guest preview can overwrite an actual reply

**Browser · workflow defect.** Record Maybe for a synthetic two-person invitation. Open Invite Preview for that invitation and choose the first person inside the frame. The frame announced a saved RSVP. The existing event response changed from Maybe to Yes with only that person attending. The same live RSVP destination is also used by other organizer preview links. A rehearsal can change a guest's answer and subsequent headcounts without a deliberate organizer override.

Render a read-only example or an isolated practice interaction for every control labeled Preview. Keep “Record a reply” as the explicit, audited path for changing a response. Include the guest page **and** an identifiable invitation-email preview where the organizer is reviewing a send. [Invite preview](../views/admin/invite-preview.ejs) · [Preview routes](../routes/admin.js) · [RSVP save path](../routes/public.js) · [Guest autosave](../public/js/rsvp.js)

<a id="ux-04"></a>

### UX-04 · Manage Roster silently loses the chosen event

**Browser · navigation and scope.** On Dashboard, select a later game and Load. Open **Manage Roster** from Quick Actions. “Generate links for” now selected the earliest upcoming game. The URL did not carry the chosen event. By contrast, **Edit event → Manage Invitees** preserved it. The RSVP dialog names the destination event, but catching the switch then is the organizer's last defense against recording a phone reply on the wrong game.

Global membership changes sit alongside Edit RSVP, Remove and Delete in the same row. Adding or removing a shared invitation affects the ongoing directory. An RSVP affects one game. Give these operations distinct destinations and carry the event through every event-specific link, save, error and return. [Dashboard shortcuts](../views/admin/dashboard.ejs) · [Global roster](../views/admin/roster.ejs) · [Participant editor](../views/admin/participants.ejs) · [Event selection and overrides](../routes/admin.js)

<a id="ux-05"></a>

### UX-05 · The send result overstates delivery and hides uncertainty

**Browser · misleading feedback and recovery.** Send to four synthetic addresses. The provider stub accepted three and returned an uncertain transport outcome for one. The dashboard said “3 delivered, 1 failed.” On Invite Delivery, activity resolved one delivered, one hard bounce, one accepted and one unknown. The unknown row said “No action needed.” When activity lookup was made unavailable, the page still showed “Last checked” and no outage notice. A targeted resend on the known bounce created another attempt.

“Accepted” records a handoff to the provider. “Delivered” requires subsequent evidence. A transport failure can leave receipt uncertain. The status service returns the refresh error alongside saved rows, but the view tests only its availability flag. An organizer deciding whom to contact needs the distinction, the last successful check when known, and a safe action for each state. [Bulk send result](../routes/admin.js) · [Status reconciliation](../services/invite-status.js) · [Delivery screen](../views/admin/invite-status.ejs) · [Provider contract](../README.md)

<a id="ux-06"></a>

### UX-06 · The dashboard lists destinations more clearly than it identifies the next task

**Browser · information architecture and hierarchy.** The populated desktop dashboard exposed 23 visible main-content links/buttons for this fixture. Seven cards span event details, quick actions, responses, roster, locations, schedule and recent changes. **+ New Event** was the prominent filled button even with a published upcoming game. Delete appeared in its routine action row. Both Manage Locations and Add Location led to the same destination. Testing had a place in both primary navigation and Quick Actions.

The existing default event and recent replies are good anchors. The working hypothesis is that “What needs doing for this game?” will be a more useful opening than another list of places to go. Test this against the organizer's month, including occasions when she visits only to change a permanent address. [Dashboard](../views/admin/dashboard.ejs) · [Navigation](../views/partials/admin-nav.ejs)

<a id="ux-07"></a>

### UX-07 · Setup hides ordinary decisions behind technical language and loses edits on error

**Browser + source · form design, privacy language and recovery.** In Edit Event, change the arrival note, enter a one-character public URL slug and save. The error explained the slug length, but both the attempted slug and the new note disappeared. In the general create form the optional slug precedes date and venue. A future game requested as published at creation is forced to draft, while Edit Event can publish it. The dashboard has no direct Publish action.

“Public URL slug” and “sharing it publicly” also invite the wrong expectation. The clean-session 404 versus invited-session 200 demonstrates why a shared event page address alone is insufficient. Lead with date, venue and time, state the future-draft rule up front, preserve invalid submissions, and put address customization under optional link settings. Explain exactly which guests can open the page and where names may appear. [Event form](../views/partials/event-form.ejs) · [Event editor](../views/admin/event-edit.ejs) · [Admin validation](../routes/admin.js) · [Event access](../routes/public.js)

<a id="ux-08"></a>

### UX-08 · A valid date exception disappears from the schedule

**Browser + fixture · navigation/data presentation defect.** Create a game on the Sunday after a future fourth Saturday through the general create handler. Its title appeared in the dashboard selector. Events still offered an empty Saturday slot and did not list the Sunday game. The history builder looks up saved records only at generated fourth-Saturday dates. A real game could be overlooked or created twice. A historical gap labeled “Missing record” also presumes a game should have been recorded.

Show booked games by their actual dates alongside the recurring suggestions. Keep both entries if two games exist, and describe an empty slot neutrally. Whether an exception replaces the usual game in the organizer's plans remains an owner question. [Calendar builder](../services/events.js) · [Events page](../views/admin/events.ejs)

<a id="ux-09"></a>

### UX-09 · The reminder lives under Invite Preview

**Browser + source · discoverability and feedback.** Open Notifications to arrange a reminder. The reminder card offers wording and a test message. The event action is on Invite Preview, next to the immediate bulk send. Clicking Queue before sending any invitations returned a no-recipients error. After the mixed mailing in UX-05, the same control queued two recipients, the delivered address and the accepted address with a message ID. One of these households had already replied. The confirmation followed the attempted action.

“Already received” overstates the eligibility test. The preview also contains fixed “9:00 AM Eastern” text alongside the computed schedule. Put eligibility, local date/time, existing queue status and the event name beside the queue action. Keep the automatic event-day summary visibly distinct from the manually queued reminder. [Reminder controls](../views/admin/invite-preview.ejs) · [Notification settings](../views/admin/notifications.ejs) · [Eligibility and timing](../services/reminders.js) · [Summary scheduling](../services/rsvp-summary.js)

<a id="ux-10"></a>

### UX-10 · Household, player and invitation counts answer different questions

**Browser + source · terminology and mental model.** Add one two-person household and three individuals. The bulk action offered to send to four “invitees.” Five people were represented. With one household member coming and the other declining, Dashboard showed “2 responded.” Both answers were arithmetically reasonable. Only one household had made a choice. Moreover, the dashboard's “invited players” denominator comes from today's active roster, even before a message is sent. Adding a new active member can change an old game's displayed pool.

Count addresses when sending, people when planning chairs, and RSVP responses when describing intentions. Show unknown or unsent delivery separately from no reply. Historical recipient snapshots would be a separate business/data decision. Existing records cannot establish who was physically present or who received an untracked old invitation. [Household expansion](../services/party.js) · [Dashboard counts](../views/admin/dashboard.ejs) · [Roster queries](../routes/admin.js) · [Send count](../views/admin/invite-preview.ejs)

<a id="ux-11"></a>

### UX-11 · “Historical Attendance” describes a different measure from the one calculated

**Browser + source · reporting accuracy.** Open Stats with one past event, two future events and one standalone test event. A household with two Yes responses showed **50%, 2 / 4** under “Shows / Events.” The denominator included all four games. The numerator counted household Yes records, even where only one person planned to attend. There was no check-in observation. “View roster” opens the publication-gated event page, which can hide names or return 404 for drafts.

Use an event-specific expected-player list and notes for day-of planning. In history, describe exactly which RSVP records and dates are included. Preserve access to the existing underlying records. Confirm the intended denominator with Michael before changing a published statistic. [Stats view](../views/admin/stats.ejs) · [Stats query](../routes/admin.js) · [Summary email](../services/email.js)

<a id="ux-12"></a>

### UX-12 · Phone layout separates the player from the action

**Browser · responsive hierarchy.** At 390 px the admin bar was 54 px high. Dashboard and Locations were fully visible, Events extended beyond the right edge, and Roster ended at x=627. The bar scrolls horizontally. The delivery table was 644 px wide in a 292 px content area (222 px at a 320 px viewport). The action sits in the last column. Identifying a player and choosing a resend can require two independent sideways scrolls across the journey. The page itself fit the viewport. The participants list already reflows into labeled rows.

Use a visible compact navigation control and stacked delivery rows on narrow screens. Keep name, status and action together. Preserve desktop table scanning, and retain the guest's comfortably sized response choices. Existing mobile nav links measured 34 px high. A proposed 44 px target for frequent standalone controls is a comfort goal. WCAG's minimum sizing criterion has a 24 px threshold and exceptions. [Styles and breakpoints](../public/css/styles.css) · [Delivery table](../views/admin/invite-status.ejs) · [WCAG target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)

<a id="ux-13"></a>

### UX-13 · Visible labels, keyboard focus and status contrast need repair

**Browser + source · accessibility.** On the shared event form, seven non-checkbox controls had visible label text and zero associated HTML labels, including date, venue and time. The two wrapped checkboxes had labels. After activating Edit RSVP, focus remained on the underlying row button, outside the visible modal. Its overlay had no dialog role. Tab users can start in the wrong place. On mobile the “Names hidden” pill used 13.6 px text, RGB (109,143,173) on (233,249,252), approximately **3.14:1**. This is below the 4.5:1 threshold for ordinary text.

Associate labels, identify the dialog and event, manage focus on open/close, and make state changes perceivable without relying on color. Reserve stronger contrast for status and actions. Retain the existing words and symbols that distinguish guest response choices. [Event fields](../views/partials/event-form.ejs) · [RSVP editor](../views/admin/participants.ejs) · [Status colors](../public/css/styles.css) · [WCAG contrast minimum](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)

<a id="ux-14"></a>

### UX-14 · Explanatory copy uses space needed for the work

**Browser · visual refinement.** In the populated dashboard's first card, “Current Event,” “View event,” “Selected event” and a sentence about keeping the game front and center precede the title or describe the interface. On a 390 px first screen, the title and venue details were visible while the event actions were farther down. Distinguish the selected date, place and next action with type and spacing. Remove descriptions of how the screen is arranged. Preserve actionable explanations about who gets a message or who sees names. [Dashboard](../views/admin/dashboard.ejs) · [Layout](../public/css/styles.css)

## 6. Root-cause analysis

| Cause | Evidence | Design consequence |
| --- | --- | --- |
| Browser behavior diverges from the intended form contract | A passing test suite coexists with inert creation, unconfirmed deletion and failed multipart saves (01–02). | A successful route response or the presence of button text cannot certify a journey. Exercise the rendered page with its normal headers, encoding and inputs. |
| One screen mixes three scopes | Roster management, event overrides and a personalized guest view reuse the same people and links (03–04, 10). | Make global, event-specific and example-only actions legible. Keep the event identity visible through completion. |
| Technical states are translated too early | An accepted send becomes “delivered,” a provider outage becomes “Last checked,” and a Yes becomes a “show” (05, 09–11). | Describe only what the records establish, with the unit, time and next available action. |
| A recurring suggestion doubles as the calendar inventory | The schedule omits a valid exception that the selector can load (08). | Distinguish an actual booking, a suggested date and a past gap. |
| Every feature competes for entry-point status | Testing, venues and the monthly task sit at similar prominence. The competition is more pronounced on a phone (06–07, 12–14). | Give the current task priority. Leave direct paths to calendar and directory work. |

The application is a hybrid. Its default event selection already suits a monthly organizer. The surrounding navigation follows entities (locations, roster) and features (notifications, testing, stats). The evidence supports an event-centered **default**, with independent routes for work that spans months. Whether the organizer wants to start with the next event, the calendar, or a player lookup is still a validation question.

## 7. Alternative redesign approaches

| Approach | Expected usability benefit | Complexity and migration risk | Impact on existing users |
| --- | --- | --- | --- |
| A. Incremental repairs | Repair failed controls, truthful delivery states, safe preview, labels and focus. Fastest way to restore confidence in individual actions. The directory/event split and reminder detour persist. | Small to medium assignments, low migration risk. Existing routes and views continue to carry the workflow. | Familiar navigation, little relearning. Valuable even if later restructuring is rejected. |
| B. Focused restructuring | Add a consistent event heading and task links to the existing views. Bring invitation, reminder and RSVP decisions under that heading. Retain a global directory and calendar. Directly addresses the wrong-game transition and ambiguous next action. | Medium overall, staged after repairs. Main risks are losing deep links, changing a default recipient set, or hiding a less frequent task. No new framework or database migration is required for the core proposal. | Some labels and entry points move. Keep old admin links resolving to the equivalent task and keep guest links stable. Validate with the organizer before retiring shortcuts. |
| C. Comprehensive redesign | A new interaction model across admin and guest screens could deliver greater visual consistency. The present evidence does not establish a benefit for rebuilding guest RSVP, scheduling or storage. | Large, high migration and regression risk across sessions, old invitations, household responses, live sends and background work. Longest time before the organizer sees relief. | Highest relearning cost and longest QA cycle. Appropriate only if testing rejects the focused model across multiple responsibilities. |

## 8. Preferred recommendation and rationale

Choose **B**, delivering the reliability repairs from **A** first. Someone calling about a game supplies a date and a name. At present the organizer must decide which roster, which selection control and which Edit button correspond to that call. A persistent event title and a direct “Record a reply” path remove those decisions while using the existing override operation. Conversely, a household changing its address may have no particular game in mind. The global directory deserves its own entry.

Preserve the Express/EJS screens, SQLite data model, workers, delivery history, existing access rules, guest RSVP choices, household membership and audit trail. The colors and club identity can carry forward with targeted contrast changes. **Exclude from redesign** the mail provider, authentication mechanism, tournament rules, guest-link format and deployment. Confirm any new attendance definition or requested additional feature in separate work. The first release candidate should be reviewable without changing who gets an email or when they get it.

## 9. Proposed navigation and screen concepts

The primary destinations are **Tournament** (the default working event), **Schedule** (upcoming, past and date exceptions), **People** (permanent shared invitations). **More** contains Saved locations, Email wording & tests, RSVP statistics, Practice events and Sign out. On phones, make the additional destinations available in a named menu. Link to Saved locations from setup as well. These labels are candidates for testing.

The following screen sketches are proposals. Brackets mark actions. Example numbers illustrate distinct units.

### Tournament home

```text
Tournament      Schedule      People      More
January Euchre · Saturday 23 January       [Change tournament]
Practice Hall · 6–9 PM                     [Edit details]
Event page published · Names hidden on event page

Invitations                   4 addresses
1 delivered · 1 awaiting confirmation · 1 bounced · 1 outcome unknown
[Review delivery]

Replies                       5 people on the current list
1 coming · 1 declined · 0 maybe · 3 no reply
[Record a reply]              [View event-day list]

Day-before reminder           Ready to review · 2 eligible addresses
[Review reminder]
```

- **Empty** — show the next suggested date and “Set up tournament.” If a venue is needed, provide “Add location” with a return to that date.
- **Draft** — emphasize “Review event details.” Show who can see the event page and whether any invitations have already been sent. Avoid implying that publication sends mail.
- **Live** — lead with unresolved invitation issues or replies, according to the evidence available. **Event day** — elevate the list and notes. **Past** — name the historical date, retain authorized corrections, and offer a route to the next game.
- Keep a manual event switcher. If only past games exist, identify the last game as past and show the next suggested date separately.

### Set up a tournament

```text
Set up tournament
Date [fourth Saturday suggested]       [Choose another date]
Venue [Saved locations]                [Add location]
Time [6 PM] to [9 PM]                  Title [Dunedin Euchre Night]
What should guests know? [arrival note]

Event page       Draft
Attendee names   Hidden on event page
[Optional link settings]               [Save draft]
```

Return to the same draft after adding a venue. Preserve edits and focus the invalid field on error. After saving, offer **Publish event page** and **Review invitations** as separate, explicit choices. For past or same-day creation, retain the publication choices the current rules allow.

### Invitations and reminders for one event

```text
January Euchre · Invitations
Audience         All 4 active addresses (5 people)    [Review list]
Other recipients [Send to one or two people]
[Preview email]  [Preview guest page · read-only]
[Review send]    →   Send invitations to 4 addresses for January Euchre?

Delivery         Player / household | Last known result | Next action
Reminder         Friday 22 January · 9 AM EST · 2 eligible addresses
                 Includes eligible households that have replied.
                 [Review and queue reminder]
```

Review shows the target date, address count and effect before a live send. Keep known bounces, missing records and uncertain outcomes distinct. If a refresh fails, keep saved rows on screen and say that newer activity is unavailable. The published event-page address and a guest's personal RSVP link need distinct labels and explanations.

### Replies and event-day list

```text
January Euchre · Replies                   [Change tournament]
Coming 1       Maybe 0       Declined 1       No reply 3
Person         Household       Reply         Note       [Record reply]
Player A       Shared invite   Coming        Side door
Player B       Shared invite   Declined

Record reply for this household · Saturday 23 January
[Choose who is coming]  [Note]               [Save reply]
```

Keep the existing household record for saving, while listing individual attendees for chair count. On a phone, show name, reply and note together. The separate People page offers **Edit household**, **Stop future invitations** and, under deliberate permanent management, **Delete household and history**. Give the current job one primary action. Use text labels for state and persistent errors beside the relevant decision.

## 10. Before-and-after workflows

Counts below are **control activations**, starting on the named screen. Selecting an option counts once. Typing, scrolling, automatic redirects and reading do not count. Proposed counts are design targets, not measured gains. A failed action is recorded as blocked.

| Job and starting point | Baseline path and outcome | Proposed path and target |
| --- | --- | --- |
| Set up next game, home with venue saved | + New Event → blocked at **1**. Schedule → Create event → blocked at **2**. With the scheduled dialog supplied as a fixture, choose venue → Create Event worked. | Set up tournament → choose venue → Save draft (**3**). Date and time default. |
| Publish a saved draft, event home | Edit event → check Publish event page → Save Changes (**3**). | Review details → Publish event page (**2**). Name visibility and audience are shown before activation. |
| Correct a household reply, later game selected, change Maybe to No | Edit event → Manage Invitees → Edit RSVP → choose No → Save RSVP (**5**). Manage Roster instead requires checking/reselecting the game. | Replies → Record reply on the household → choose No → Save reply (**4**). The same game is named at each step. |
| Send a full batch and inspect the result, event home | Invite Preview → Confirm and send → Invite Delivery (**3**). The intended dialog was absent, and the flash overstated delivery. | Invitations → Review send → Send to named audience (**3**). Land on dated results with accepted/unknown states. |
| Queue an eligible reminder, event home | Invite Preview → Queue Day-Before Reminder (**2** observed, intended confirmation absent). Eligibility count appeared afterward. | Review reminder → Confirm queue for the displayed eligible count (**2**). Return to the queue status. |
| Check one household member in a guest's two-person invitation | Open personal invitation → select the named person (**2**). Autosave gave immediate, specific confirmation. | Retain the same **2** activations and named result. |

## 11. Prioritized recommendation register

Each ID joins the affected workflow, reproduction and source references in section 5 to the assignment below. P0 means unreliable completion or significant operational risk. P1 means substantial workflow improvement, P2 a meaningful secondary improvement, and P3 optional refinement. Effort ranges from a localized change (**S**) through related views, routes and browser checks (**M**) to multiple workflows (**L**). Estimates exclude owner testing.

| ID · priority · effort | Change and expected benefit | Dependencies and risks | Measurable acceptance check |
| --- | --- | --- | --- |
| [UX-01](#ux-01) · P0 · M | Restore rendered create, cancel, sort and confirmation controls. Prevent an unintended send or deletion. | Keep current headers, server authorization and CSRF. Inventory inline handlers and forms already using external listeners. | In a normal browser, both create entries open, cancel returns focus and sort visibly reorders mixed data. Canceling a deletion or send removes zero rows and sends zero messages. A single confirmation performs the operation once. Repeat for other consequential forms that previously relied on inline confirmation. |
| [UX-02](#ux-02) · P0 · M | Make native create/update venue submissions work with validation. Unblock first setup. | Multipart handling, upload limits, validation timing and cleanup. No invalid submission may leave a file or record behind. | From an empty database, save a venue without a photo, select it in a new game, then update it with a valid fixture photo. Invalid requests are rejected with zero persistent changes. |
| [UX-03](#ux-03) · P0 · M | Make every organizer preview safe to explore. Protect real replies and counts. | Reuse guest rendering. Inventory preview links in edit/test/notification surfaces. Keep deliberate guest links and audited overrides available. | Try a choice and a note via every live-event path labeled preview. Before/after response contents, change count and queue are identical. A normal guest save and an explicit admin override each still work. |
| [UX-04](#ux-04) · P1 · M | Scope reply editing to the named event and permanent membership edits to People. Reduce wrong-game corrections. | Preserve old deep links, event query parameters, validation returns and after-start admin rights. | With two events, open the later one and follow each event-specific route to a household. Save and return. Only the later game's reply changes. Global membership actions name their all-games effect. |
| [UX-05](#ux-05) · P0 · M | Distinguish accepted, delivered, bounced, unrecorded and uncertain results. Show saved data and refresh failures together. Prevent duplicate or missed follow-up. | Reuse durable history and conservative retry semantics. Unknown is a possible accepted send. Do not add automatic retries. | For the four-address fixture, initial feedback says three accepted and one uncertain. Refreshed rows account for all four, with exactly one confirmed delivery. Simulated activity outage preserves rows, labels freshness and gives a recovery instruction. Unknown never offers an automatic resend. |
| [UX-06](#ux-06) · P1 · L | Organize Home around one game and its next task. Retain direct access to cross-game work. | Depends on UX-04/05 state semantics and organizer validation. Preserve useful shortcuts and bookmarks during transition. | Empty, draft, published, event-day and past-only fixtures each show the correct date, state and a relevant primary action. From Home the organizer can reach event replies, invitations, schedule and global People without first opening Edit Event. |
| [UX-07](#ux-07) · P1 · M | Lead with event essentials, retain entered values on errors and explain publication/access at decision time. Reduce re-entry and mistaken sharing. | Future-draft creation rule, slug redirects, saved/legacy venue details, existing name visibility. Depends on venue repair for first setup. | An invalid optional slug leaves all other entered values intact, identifies the field and can be corrected in place. A user can save a future draft without encountering slug terminology, then identify who can open its published page. No message is sent by publishing. |
| [UX-08](#ux-08) · P1 · M | Include actual off-pattern games in upcoming and historical lists, and distinguish suggested slots. Restore calendar completeness. | Preserve same-date multiple events, date ordering and test-event separation. Avoid interpreting gaps as cancellations. | Calendar fixtures with a Sunday exception, two games on one Saturday, one past exception, a gap and a test event display each real game once and keep the test event out of ordinary lists. |
| [UX-09](#ux-09) · P1 · M | Show reminder eligibility, local time, manual queue and automatic summary on the event. Make the next email predictable. | Needs UX-05 statuses. Preserve recipient rules, timezone settings, existing queue uniqueness and uncertain-send safeguards. | Before send, explain zero eligible addresses without submitting. For the mixed fixture, display two eligible beforehand and queue exactly two. Display the actual configured time and zone. A second visit shows the existing queue. Summary remains identifiable as automatic. |
| [UX-10](#ux-10) · P1 · S | Label people and addresses explicitly at send, delivery and headcount decisions. Reduce seating and audience errors. | Keep existing household expansion and roster basis. Historical inference is limited by available data. | A two-person household plus three singles reads “4 addresses / 5 people” where audience is reviewed. One person coming and one declining in the household yields 1 coming, 1 declined and 3 no reply. Before sending, the active roster is never described as confirmed recipients. |
| [UX-11](#ux-11) · P2 · M | Label history as RSVP history, explain its basis, and direct event-day work to names and notes. Avoid treating intention as attendance. | Owner approves denominator, eligible dates and treatment of test events. Retain compatibility with old replies and partial households. | For the UX-11 fixture, displayed numerator, denominator, date scope and unit reconcile to the approved definition. No metric claims check-in. Historical/event-day list remains available to the admin with event-page names hidden or the event in draft. |
| [UX-12](#ux-12) · P1 · M | Bring mobile navigation, delivery status and row actions into reach. Reduce sideways searching. | Preserve wide-screen tables, household context and long-name wrapping. | At 320 and 390 CSS px, the user can open People and identify a player's delivery state and action without horizontal scrolling. Long names and statuses wrap. Aim for 44 × 44 px for frequent standalone mobile controls. |
| [UX-13](#ux-13) · P1 · M | Repair accessible names, dialog focus and state contrast. Support keyboard and low-contrast viewing conditions. | Keep real form labels and existing state text. Check all repeated instances and intentionally hidden forms. | Each visible input has an accessible name matching its label. Keyboard opens the RSVP editor, reaches its fields/actions, stays inside while modal, and returns to the opener after Cancel/Escape. Ordinary status text meets 4.5:1. Check renamed controls in one screen-reader walkthrough. |
| [UX-14](#ux-14) · P3 · S | Remove explanatory filler and consolidate duplicate shortcuts. Make venue, date and next action quicker to scan. | Final wording follows UX-06 and organizer vocabulary. Retain operational explanations. | Each retained shortcut has a distinct purpose or is deliberately repeated at the point of use. In the revised phone home view the selected event and primary action are visible together at 390 × 844 with ordinary text size. |

## 12. Proposed implementation roadmap

These are candidate assignments for later approval. Each has a separately verifiable outcome. Begin organizer validation of the proposed layout while reliability repairs are being considered.

| Order | Independently reviewable assignment | Exit evidence |
| --- | --- | --- |
| 1a | UX-01, restore confirmation for consequential operations. | Cancel and confirm browser cases on disposable records and a stub sender. |
| 1b | UX-01, wire the two create entries, cancel and sort controls. | Both normal entry points and the mixed-order sort work under the shipped headers. |
| 1c | UX-02, repair venue form submission. | First-run create and update succeed in-browser with and without a photo, and invalid requests leave no residue. |
| 1d | UX-03, isolate live-event previews. | Attempts to respond in each preview leave stored replies untouched. Guest and override regressions pass. |
| 1e | UX-05, correct the bulk-send receipt. | Accepted, explicit failure and uncertain attempts reconcile with saved records. |
| 1f | UX-05, repair refresh/error presentation and recovery guidance. | Activity outage, bounce, missing and uncertain cases are individually distinguishable. |
| 2a | UX-04, preserve event identity across the existing routes. | Two-tournament phone correction changes only the chosen date, including error/return paths. |
| 2b | UX-10, establish count labels and household examples. | Same fixture reconciles across Dashboard, Invite Preview and Invite Delivery. |
| 2c | UX-08, reconcile the schedule with actual dates. | Ordinary Saturday, exception, gap and multi-game cases pass independently of a redesigned home. |
| 2d | UX-07, retain invalid form submissions and clarify event-page options. | Bad slug, future draft, legacy venue and clean/invited-session checks pass. |
| 3a | UX-06, prototype navigation and the event heading with existing links. Validate using section 13 before changing the default landing view. | Organizer finds the correct game and can distinguish People from its replies. |
| 3b | UX-06, introduce state-specific Home and relocate maintenance links. | All five home states, old admin entry links and manual event switching work. |
| 3c | UX-09, present existing reminder/summary schedules in event context. | Eligible count, scheduled time, queue outcome and automatic summary agree with existing services. |
| 3d | UX-11, clarify the event-day list and historical measure. | Owner-approved definition reconciles to fixture records and reports no unobserved attendance. |
| 4a | UX-12, reflow mobile navigation and delivery rows. | Pass the 320/390 px tasks and desktop repeat. |
| 4b | UX-13, associate form labels and repair dialog behavior. | Keyboard and screen-reader checks pass on a shared-household correction. |
| 4c | UX-13, adjust status contrast. Then apply UX-14 copy edits as a separate optional change. | Record measured color pairs and compare the first mobile viewport with the baseline. |

Carry browser checks from the first stage into later assignments. Keep the guest-link, access, roster, email selection and worker tests as regression coverage. A prototype can use paper or static Markdown screen concepts. No technology migration is needed to test the central hypothesis.

## 13. Administrator usability-testing plan

Michael can run a 30–40 minute session on the administrator's usual device. Use a synthetic roster, two upcoming games, one past game, and a fake inbox with one bounced invitation. First ask her to describe what she does between one game and the next. Give one goal at a time without naming screens or pointing. Start with a supplied venue and draft when a known baseline blocker would prevent a later task. Record that intervention separately. Keep the destructive actions disposable.

| Prompt to read aloud | Watch for | Successful completion | Friction to record |
| --- | --- | --- | --- |
| 1. “You have just opened the site. When and where is the next game, and what still needs your attention?” | First place she looks, date chosen, how she interprets delivery and replies. | Identifies correct game, venue and one supported outstanding task. | Opens several tools to orient herself or treats a draft as already mailed. |
| 2. “Prepare next month's game at the saved hall. Keep it private while you check the details.” | Route into setup, confidence in defaults, when she expects mail to go out. | Correct date, venue and time saved as a draft, with zero sends. | Re-enters fields, tries Testing, or cannot tell whether guests have been contacted. |
| 3. “The details are ready. Make the event page available to invited guests, check what they will see, then invite the usual list.” | Prediction before each commitment, privacy expectation and audience count. | Publishes with intended name visibility, previews without changing a reply, authorizes one mock batch. | Shares the event address as a personal invitation, changes a reply in preview or initiates a second batch. |
| 4. “One household says its invitation never arrived. Work out what you know and what you would do next.” | Distinguishes bounced, accepted and unknown. Note where she looks for the address. | Finds the right household, explains the evidence and chooses a targeted follow-up consistent with its status. | Assumes all accepted mail arrived, repeats a batch, or treats uncertainty as proof of failure. |
| 5. “For the later game, one of two people sharing an invitation phones to say only they can come.” | Whether the event date survives navigation, and whether she changes membership or a reply. | Correct individual appears as coming for that date. The other event and shared household stay intact. | Returns to the wrong month, edits the global membership or cannot verify the saved headcount. |
| 6. “Arrange the usual reminder. Before committing, tell me who will get it and when.” | Where she expects scheduling, whether she assumes only nonresponders qualify, recognition of the summary. | Identifies eligible addresses and local send time, queues one reminder and verifies its status. | Edits a template or sends a test instead, or cannot distinguish the reminder from the automatic summary. |
| 7. “It's game day. How many chairs are needed for people who said yes? Find a note from a guest. Then tell me what last month's numbers can establish.” | Counts people versus addresses, finds notes, interprets RSVP history. | Correct expected headcount and note, and describes a past reply as an intention. | Counts households as chairs, assumes everyone showed up or uses the public page to find hidden names. |

Record the first destination, completion without help, wrong-game changes, unintended sends, backtracks, approximate time and the words she uses. Ask for a confidence rating (1–5) after each task. Stop a task if a blocker is established and move to the next prepared state. Repeat the three most difficult tasks using the concepts and different fixture dates. Record improvements alongside any familiarity she gained in the first round.

After each task, ask one neutral question such as “What were you looking for there?”, “What did you expect that button to do?”, “How did you know it had worked?” or “What would you call this list?” Prioritize another design pass if she still selects the wrong event, misidentifies a message audience, or needs coaching to distinguish a practice action from a live one.

## 14. Risks, assumptions, limitations and open questions

- **Confidence is high** for the reproduced Chrome behaviors and source-backed counting rules. It is **moderate** for the proposed navigation and predicted efficiencies. The administrator's reported confusion is direct background for this assignment. The review did not observe her behavior.
- The setup blockers prevented an unassisted empty-to-first-event journey. Supplied states are identified in section 2. The genuine guest invitation and admin sign-in paths were exercised against a stub only. Provider latency, real-world delivery, inbox usability, map content, file-picker/photo success, production configuration and live worker timing were outside the hands-on results. Worker/adapter tests and source established the intended behavior. The event-day summary was exercised as a test message.
- Reviewed responsive Chrome, including a touch-emulated guest session. Real iOS/Android devices, Safari, screen readers, large production-sized lists, service-worker/offline behavior and a complete accessibility audit were outside this pass. The color result is for one measured pair. No production data was used to estimate frequencies.
- Current data can establish a sent attempt, sometimes delivery, and a stated RSVP. Whether Michael wants historic invite-list snapshots or actual attendance is unknown. Either would require a separate requirement and evidence source. The additional feature mentioned in the brief was not assumed.
- Use the session to learn how she plans. Does she start from a calendar or from the next named event? What does she call people sharing one address? How often does the venue or date change? Is the requested response-by time in reminder wording an organizing preference distinct from the enforced start-time cutoff? Which device does she use at the venue?

## 15. Decisions requiring owner approval

| Decision | Proposed starting point |
| --- | --- |
| Which work should proceed first? | Authorize the P0 control, venue, preview and delivery repairs as separate assignments, each with a rendered-browser acceptance case. |
| Which navigation and labels should be prototyped? | Test Tournament / Schedule / People with the existing organizer. Use her terms and confirm that global maintenance is findable before moving it. |
| What should historical statistics communicate? | Start with RSVP intentions. Approve population, time window, test-event exclusion and treatment of shared invitations before changing a denominator. |
| What should event and message wording promise? | Confirm terminology for publication, invitation audience, delivery uncertainty, reminder eligibility and requested reply-by time. Preserve the current access, scheduling and recipient rules unless separately authorized. |
| How should deviations from the usual Saturday appear? | Display each actual booking on its saved date. Ask whether the suggested Saturday should also remain visible when that month has a different booking. |
| What is the next validation gate? | Run the seven tasks with synthetic data. Approve the focused structure, amend it, or retain incremental repairs based on observed task completion. Scope the separately requested feature afterward. |

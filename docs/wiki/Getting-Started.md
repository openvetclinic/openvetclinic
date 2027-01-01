# Getting started

To try the local demo, install Node.js 22.12+ and Docker with the Compose plugin, then run this from a checkout of [the repository](https://github.com/openvetclinic/openvetclinic):

```sh
npm ci
npm run demo
```

Open [http://localhost:3000](http://localhost:3000). Choose **Alex Rivera** (Admin) under **Demo clinic quick sign-in** to try the full walkthrough.

To try the [client portal](Client-Portal), open **Client portal** on the sign-in page. In the local demo without SMTP, use `olivia@example.test` and follow the demo sign-in link.

## Start from Overview

The online **Overview** is the clinic’s operational console. It uses the full available workspace width, expanding on wide monitors and reflowing on smaller screens. The compact top bar shows the clinic-local date and offers **Status board** and **+ Book appointment**, as permissions allow.

- **Daily operations:** The compact KPI strip above the queue shows **Today’s visits** (excluding cancellations and no-shows), **Waiting** (checked in), **In exam** (in room or with doctor), and **Ready for checkout** with `appointments.read`. With `clinical.read`, it shows **Pending labs** (results awaiting review) and **Pending refills** (requests awaiting a decision).
- **Today’s appointment queue:** Check visit statuses and use row **Actions**, or select **View schedule** for other dates. On wider screens, the rail beside the queue shows the live **Clinic census** by care area and **Overdue tasks**, as permissions allow.

Below the queue, each available worklist shows a count and previews up to four entries:

| Panel | What you can see and open |
| --- | --- |
| **Pending lab results** | With `clinical.read`, see results awaiting review across all doctors, including critical or abnormal flags. Select a patient to open their chart, or **Open lab queue** to go to [Lab results](Labs-and-Attachments#review-results-and-log-client-follow-up). |
| **Prescription refills** | With `clinical.read`, see pending requests with the patient, drug, and client. Select **Open refill queue** to [review requests](Prescriptions-and-Controlled-Drugs#review-refill-requests). |
| **Room & inpatient board** | With `appointments.read`, see patients in exam, treatment, or inpatient care and select **Open status board**. With `clinical.read`, you also get **Open inpatient ward**. If you have `clinical.read` but not `appointments.read`, the panel is titled **Inpatient board** and lists active admissions only. |

See [Overview permissions](Roles-and-Permissions#overview-permissions) for the full breakdown. Actions in the linked screens still require their usual permissions.

Overview does not show financial figures. For daily totals and, with financial report access, today’s net revenue, open [Reports → Daily overview](Reports).

## Use a keyboard or touch screen

On the staff workspace, sign-in, client portal, and online booking screens, press **Tab** to reveal **Skip to main content** before moving through navigation. Use it to jump to the main screen area. Focus indicators show the active control, and shared dialogs expose their titles and any instructions to assistive technology. Appointment badges pair symbols with written statuses so color is not the only cue.

On tablets and devices with coarse touch pointers, controls such as compact actions, board handles, and flowsheet cells have targets at least 44 by 44 CSS pixels.

## Search the workspace

Select **Search** in the header or press **Ctrl+K** (**Cmd+K** on Mac). Do this from any signed-in workspace screen to find permitted screens, quick actions, clients, pets, and invoices. Type part of a name, phone number, microchip, or an invoice number, or try an action such as **Book appointment**. Available results depend on your [permissions](Roles-and-Permissions#workspace-search).

Use **↑** and **↓** to move through results and **Enter** to open the highlighted item. Press **Escape** to close the palette and return focus to the previous control. If leaving a chart would discard an unsaved entry, the app asks before navigating; cancel to stay on the chart.

![Command palette highlighting a pet match over Clinic overview](images/command-palette.png)

## Scan an exact code

When online, staff with client-read or catalog-management access see **Scan** in the header. Select it to open **Scan lookup**, then scan into **Scan code** or type a microchip, rabies tag, product barcode, SKU, or lot number and choose **Look up**. Exact matches depend on your permissions. If none are found, **Search workspace** opens the command palette with the scanned code as its query for a broader search.

A keyboard-wedge reader acts like a keyboard. Configure it to send Enter or Tab after the code. To open Scan lookup automatically, scan when focus is outside editable fields and no dialog is open. The workspace recognizes bursts of 4–100 characters with less than 50 ms between keys, including the terminator. If a scan is not detected automatically, use the manual field. See [scan check-in](Schedule#check-in-from-a-scan) and [inventory lookup](Inventory#look-up-a-product-or-lot-by-scan).

## Demo walkthrough

1. In [Clients & pets](Clients-and-Pets), find or create a client and an active pet. In **Edit client**, add a fictional household member and tag, then try **Client details** and **Filter by tag…**.
2. Select **+ Book appointment** on **Overview**, use **Book** on the pet’s record, or select **Book appointment** in [Schedule](Schedule). Book for the current clinic-local date so the appointment appears on the board.
3. On the [Status board](Status-Board), choose **Check in**, then **Move to room** and **With doctor**. In [Visit notes](Visit-Notes), insert the visit-type template, review the default exam findings, and watch the draft autosave. Select **Sign note**, then **Sign and lock**; try **Add addendum** to record a correction without changing the original.
4. Try the [clinical workflows](Clinical-Workflows) for the same visit: prepare and sign a fictional consent, download the archived PDF, save discharge instructions, and assign a **Staff tasks** follow-up. Sending discharge email requires SMTP; use fictional addresses with a local mail catcher.
5. In **Clients & pets**, open the client's **Account & Ledger** and record a small fictional deposit. Back on the board, select **Ready for checkout**, then open [Checkout](Checkout). Add a charge, apply the deposit as credit, and record a second fictional payment or leave a balance due. Review the entries on the receipt. Open **Search** and enter its invoice number (for example, `#123`) to return to checkout for that visit. In **Patient chart**, try **Export record**.
6. Find **Maple** in **Clients & pets** and open **Chart → Vaccines & Recalls**. Sign the sample rabies vaccination and download its PDF. See [Vaccines and recalls](Vaccines-and-Recalls) to try the follow-up queue and postcard export.

To see what pet owners can do, watch the [client portal walkthrough](https://github.com/openvetclinic/openvetclinic#client-portal). It covers magic-link sign-in, household records, appointment requests, and how a veterinarian approves a refill in the staff queue.

For inpatient care, open [Inpatient](Inpatient) and choose **Open flowsheet** for a seeded admission. To try a new admission, check a patient in and admit them before checkout. Select **Wall TV view** to see the [read-only board](Status-Board#wall-tv-view).

To try [labs and attachments](Labs-and-Attachments), open the same patient's chart, place a fictional lab order, and enter a result. Assign the order to Alex Rivera to find it in **Lab results** under **My queue**. You can also upload a sample file from the chart or checked-in visit.

To try [Inventory](Inventory), open a demo product's **Item details** in [Price catalog](Price-Catalog) and enable **Track inventory**, then receive a fictional lot before recording the product as completed work. Check **Stock on hand** before and after recording the charge.

In **Staff roster**, open [My roster](Schedule#view-your-personal-roster) to see your own upcoming shifts and unread schedule changes. As the demo Admin, try a [multi-week rotation](Schedule#apply-a-multi-week-rotation) or [on-call assignment](Schedule#plan-and-hand-off-on-call-duty) for a demo staff member, then view the notice from that staff member's account.

Use separate fictional records to try [duplicate merges, ownership transfers, and bereavement](Clients-and-Pets#merge-duplicate-records). Merges remove the source record, and marking a pet deceased cancels upcoming booked or confirmed appointments. To try a sympathy card without SMTP, choose **Log a card sent outside the app** under **More… → Ownership & bereavement**.

The seed clinic uses America/Chicago time and USD. Open [Reports](Reports) to see the clinic's daily snapshot, review a date range on another tab, or try **Export CSV** as the demo Admin. Different [roles](Roles-and-Permissions) see different reports and actions.

To try the overnight theme, select **Dark mode** at the bottom of the sidebar, or choose **Switch to dark mode** in the palette. See [Account](Account#appearance) for how the preference is saved.

After leaving part of a fictional invoice unpaid in [Checkout](Checkout), open [Reports → Accounts Receivable](Accounts-Receivable) to see its balance in **0–30 days** and download a statement PDF. To try the accounting exports as the demo Admin, open **Reports → Financial**, apply a range that includes the invoice date, and choose **Export QuickBooks CSV** or **Export Xero CSV**.

As the demo Admin, open [Clinic settings](Schedule#clinic-settings) to review the seeded hours, closure, rooms and equipment, and dental or surgery requirements. In Schedule, try **Week** to see hours and closures, then **Day (Rooms)** to see assigned visits and equipment usage. Book a fictional patient during open hours, then open **Reschedule** to change the duration and verify the new time range.

With a separate fictional patient, choose [Send intake form](Schedule#pre-visit-intake-forms) in Schedule, select **Link only**, and open the copied link to submit sample answers. Check the patient in and review the submission under **Visit notes → Communications & intake**. On the Status board, try [Owner update](Status-Board#send-an-owner-update) using an opted-in fictional contact and an unconfigured delivery channel so no real message is sent. Review the result in the [communication log](Clients-and-Pets#communication-log).

To try [wellness plans](Clients-and-Pets#wellness-plans), create a tier with one catalog service, enroll a fictional active patient with consent, and add that service as completed work. Select **Apply wellness benefits** in checkout and verify the savings on the receipt. Add a fictional policy from the patient's **More…** menu, then create a [draft insurance claim](Checkout#pet-insurance-claims) on the posted invoice and download its form. Nothing is sent to an insurer.

As the demo Admin, open [CSV clinic import](Clients-and-Pets#csv-clinic-import). For a quick rehearsal, preview small fictional client and pet files, apply the clean preview, then preview the same source and IDs again to see them marked **Already imported**. Use **Clinic CSV export** on the same page to download an audited snapshot. The tool also supports pricing catalog, opening balances, appointments, and reminders.

Press Ctrl+C in the terminal to stop the app and run `docker compose stop` to stop PostgreSQL without deleting the demo data. See [Development](Development) for separate setup and test commands.

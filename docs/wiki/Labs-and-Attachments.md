# Labs and attachments

This page also covers [DICOM files and imaging](#imaging), including the optional PACS connection.

Open the **Patient chart** from **Clients & pets** or a checked-in visit. In the [chart summary](Clients-and-Pets#patient-chart-summary), jump to **Labs & diagnostics** for lab chart entries and up to three recent lab orders, with returned results ahead of orders that have no results yet. The standalone **Labs** tab shows orders, analyte results, review status, and trends.

## Place an order and enter results

Patient-specific lab dialogs show the patient identity summary. Check it before placing an order, saving results, or signing off.

1. In **Labs**, select **New lab order**. Choose **In-house** or **Reference lab**. Provider suggestions include **In-House Analyzer**, **IDEXX**, **Antech**, and **Zoetis**; you can also type a custom provider. Pick a preset panel or enter a custom panel code and name, assign an active doctor, and add the specimen, accession number, and notes as needed.
2. The order starts as **Ordered**. Use **Mark collected** or **Mark in progress** as work proceeds. A collected order can move to **In progress**. You can cancel from any of these three states, but not after results are entered.
3. Select **Enter results**. Enter a numeric value, a text observation, or both for each analyte. Add units, numeric limits or reference text, and the observation time if known. Saving results moves the order to **Resulted**; you can add another batch until it is reviewed. Cancelled and reviewed orders don't accept new results.

Staff enter results manually for both destinations. Creating an order does not transmit it to a provider or analyzer, import results, or create a charge.

The default flag compares the numeric value with any supplied numeric limits and marks out-of-range values **Low** or **High**. Select a flag explicitly to record a lab-reported **Critical low** (CRIT LOW), **Critical high** (CRIT HIGH), **Abnormal**, or another reported flag. Non-normal results show a warning icon and text, not color alone. **Lab trends** displays an inline chart when at least two numeric results share an analyte code and unit. The chart shades the latest numeric reference range, when available; **Trend values** lists individual observations and flags.

![Creatinine trend with a shaded reference range, flagged values, and the expanded Trend values list](images/lab-trends.png)

## Review results and log client follow-up

With `clinical.read`, [Overview](Getting-Started#start-from-overview) shows the **Pending labs** count and a **Pending lab results** preview across all doctors. Select a patient to open their chart, or **Open lab queue** to review results in the queue.

1. In the staff sidebar, select **Lab results** (`#labs`). The queue opens to **Pending review**. Staff who can sign off start in **My queue**; other staff start in **All doctors**. Use **All doctors** for the clinic-wide queue, **Abnormal only** to narrow the results, or **Needs client follow-up** to find reviewed orders with no contact logged.
2. An Admin or veterinarian with `clinical.sign` can select **Review & sign off** from the queue or the chart's **Labs** tab. Check the results, add optional review notes, and select **Sign off**. The app records who reviewed the order and when; if new results arrived after the dialog opened, refresh and review them before signing.
3. After sign-off, staff with `clinical.write` can select **Log client follow-up**. Choose phone, SMS, email, in person, or portal, and enter a summary of the contact. This records communication already made; it does not send a message. The first entry removes the order from **Needs client follow-up**. Later entries are retained, and the order shows the most recent.
4. An Admin or veterinarian with `clinical.write` can also choose **Send email** or **Send SMS** in the queue after sign-off. Check the recipient, enter a message, and send. The API needs the matching provider configured and an eligible contact. Accepted sends count as follow-up; an unconfirmed send appears in the communication log but does not mark follow-up complete. Check with the owner before retrying.

![Lab results queue filtered to My queue and Pending review, with abnormal results and a Review and sign off button](images/lab-results-queue.png)

## Add a clinical attachment

- Open **Attachments** in a checked-in visit to upload or view files for that appointment. Open **Attachments** in the patient chart for all of the patient's files at the clinic, including files not tied to a visit. Attachments also appear in the chart timeline.
- Select **Upload attachment**, enter a title, choose a category (Photo, PDF, Lab report, Radiograph, Consent, or Other), and add optional notes. Choose a file or select **Capture from camera** on a supported device to request its rear camera.
- Upload JPEG, PNG, WebP, or PDF files up to **4 MB** each (4,194,304 file bytes). Signed-in staff can also upload DICOM files (`.dcm` or `.dicom`) up to **32 MB**; [client portal uploads](Client-Portal) do not accept DICOM. The server checks that the file matches its declared type. **Capture from camera** produces ordinary images, not DICOM.
- Use **Preview** or **Download** to access the file. Uploading and deleting require `clinical.write`; viewing the list or file requires `clinical.read`.

![Upload clinical attachment dialog with file picker and Capture from camera control](images/clinical-attachments.png)

See [Roles and permissions](Roles-and-Permissions) and the [API reference](API#lab-orders-and-results).

## Imaging

### View a DICOM file

Choose **Preview** on a `.dcm` attachment. The viewer runs in the browser with no plug-in, library, or PACS.

| Control | Action |
| --- | --- |
| **Window/level** | Drag left or right to change window width, and up or down to change window level. Sliders do the same. Grayscale images only. |
| **Pan** | Select it, then drag the image. |
| **Zoom +**, **Zoom −**, mouse wheel | Zoom between 20% and 2,000%. |
| **Invert** | Invert the displayed image. |
| **Reset** | Restore zoom, position, inversion, and the image's starting window. |
| **Frame** slider | Move through a multi-frame file. |

A side panel lists the tags present in the file, such as patient name and ID, study date, modality, accession number, descriptions, image size, pixel spacing, and transfer syntax. Check that they match the chart: uploading does not verify them against the patient.

The viewer displays uncompressed and baseline-JPEG images, up to 8,192 pixels on each side. For other compressed formats (such as JPEG 2000 or JPEG-LS) or unsupported pixel formats, it explains why and you can **Download** the file instead. Deflated files cannot be opened in the viewer. The viewer is for reference and is not a calibrated diagnostic workstation.

### Request imaging

1. Open **Patient chart → Imaging**. Under **Imaging worklist**, choose a modality, describe the study requested, and select **Request imaging**. The request gets an accession number beginning `OVC`; enter it on the imaging equipment so the study can be matched later.
2. Open requests for all patients appear under **Imaging worklist** in the staff sidebar. Select **Open patient imaging** to return to the chart. **Cancel request** removes an open request from the worklist.

This is a worklist inside OpenVetClinic. It does not send orders to modalities or serve a DICOM Modality Worklist, and it creates no charge. Requests can be recorded without a PACS.

### Find, link, and view PACS studies

An administrator must first [connect a PACS](Integrations#connect-an-imaging-pacs). Without one, the **Imaging** tab says **No PACS is connected** and uploaded DICOM files remain viewable under **Attachments**.

1. In **Patient chart → Imaging → Find PACS studies**, search by patient name, PACS patient ID, accession number, or study date. Enter at least one; wildcard characters are ignored, and up to 50 studies are returned.
2. Check the patient details on the result, then select **Link to** the patient. To complete a particular request, choose it under **Link to worklist request** first. Otherwise a request with the same accession number is completed automatically.
3. Under **Imaging studies**, select **View images**. Use the **Image** slider to move through the study, or **Download** the current `.dcm` file.

A study can be linked to only one patient at the clinic. **Unlink** removes the link, not the images in the PACS, and reopens a completed request that has no other linked study. The browser never connects to the PACS: the API retrieves each image after checking the staff session and the patient's link.

See [Roles and permissions](Roles-and-Permissions#imaging) and the [API reference](API#imaging-and-pacs).

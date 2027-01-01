(() => {
  "use strict";

  const DB_NAME = "GarmentProductionCosting";
  const DB_VERSION = 8;

  const STORE_NAMES = [
    "production",
    "materials",
    "purchases",
    "expenses",
    "costing",
    "approvals",
    "attachments",
    "settings",
    "designs",
    "vendors",
    "jobCards",
    "workOrders",
    "activityLog",
    "stockMovements",
    "purchaseAllocations",
    "finishedStockMovements"
  ];

  let databasePromise;

  function openDatabase() {
    if (databasePromise) return databasePromise;

    databasePromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("This browser does not support local database storage."));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = event => {
        const db = event.target.result;
        STORE_NAMES.forEach(storeName => {
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: "id" });
          }
        });
        if (!db.objectStoreNames.contains("backupSnapshots")) {
          db.createObjectStore("backupSnapshots", { keyPath: "id" });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };

      request.onerror = () => {
        databasePromise = null;
        reject(request.error || new Error("Could not open the local database."));
      };

      request.onblocked = () => {
        console.warn("Database upgrade is waiting for another open app tab to close.");
      };
    });

    return databasePromise;
  }

  async function runRequest(storeName, mode, operation) {
    if (!STORE_NAMES.includes(storeName)) {
      throw new Error("Unknown data section: " + storeName);
    }
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const store = transaction.objectStore(storeName);
      let request;
      try { request = operation(store); }
      catch (error) { reject(error); return; }
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Database request failed."));
      transaction.onabort = () => reject(transaction.error || new Error("Database transaction was cancelled."));
    });
  }

  function recordLabel(record) {
    return record.jobCardNumber || record.designName || record.materialName || record.vendorName || record.supplierName || record.name || record.title || record.id;
  }

  function auditValue(value) {
    if (value === null || value === undefined || value === "") return "(blank)";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "object") return null;
    return String(value);
  }

  function auditFieldLabel(key) {
    return String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, ch => ch.toUpperCase());
  }

  function auditChanges(previous, next, excluded = []) {
    if (!previous || !next) return [];
    const ignored = new Set(["id", "createdAt", "updatedAt", "timestamp", ...excluded]);
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    const changes = [];
    keys.forEach(key => {
      if (ignored.has(key)) return;
      const before = auditValue(previous[key]), after = auditValue(next[key]);
      if (before === null || after === null || before === after) return;
      changes.push(auditFieldLabel(key) + ": " + before + " → " + after);
    });
    return changes;
  }

  function auditChangeNotes(previous, next, prefix) {
    const changes = auditChanges(previous, next);
    return changes.length ? (prefix ? prefix + " " : "") + "Changed values: " + changes.join("; ") + "." : (prefix || "");
  }

  function writeWithAudit(storeName, action, recordOrId) {
    if (!STORE_NAMES.includes(storeName)) return Promise.reject(new Error("Unknown data section: " + storeName));
    if (storeName === "activityLog") return Promise.reject(new Error("Activity history is maintained automatically."));
    const dbPromise = openDatabase();
    return dbPromise.then(db => new Promise((resolve, reject) => {
      const transaction = db.transaction([storeName, "activityLog"], "readwrite");
      const store = transaction.objectStore(storeName);
      const logs = transaction.objectStore("activityLog");
      const id = action === "delete" ? recordOrId : recordOrId.id;
      const previousRequest = store.get(id);
      let result;
      previousRequest.onsuccess = () => {
        const previous = previousRequest.result || null;
        if (action === "add" && previous) {
          transaction.abort();
          reject(new Error("A record with this ID already exists."));
          return;
        }
        let request;
        if (action === "delete") {
          request = store.delete(id);
          result = id;
        } else if (action === "add") {
          request = store.add(recordOrId);
          result = recordOrId;
        } else {
          request = store.put(recordOrId);
          result = recordOrId;
        }
        request.onerror = () => reject(request.error || new Error("Could not save the record."));
        const label = recordLabel(action === "delete" ? previous || { id } : recordOrId);
        const log = {
          id: "activity-" + Date.now() + "-" + Math.random().toString(36).slice(2, 9),
          action: action === "delete" ? "deleted" : previous ? "updated" : "created",
          section: storeName,
          recordId: String(id),
          recordLabel: String(label),
          timestamp: new Date().toISOString(),
          ...(action === "update" && previous ? { notes: auditChangeNotes(previous, recordOrId, "Record updated.") } : {})
        };
        logs.add(log);
      };
      previousRequest.onerror = () => reject(previousRequest.error || new Error("Could not check the previous record."));
      transaction.oncomplete = () => {
        resolve(result);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error));
      };
      transaction.onerror = () => reject(transaction.error || new Error("The change could not be saved."));
      transaction.onabort = () => reject(transaction.error || new Error("The change was cancelled."));
    }));
  }

  async function createCostingRevision(recordId, reason) {
    const cleanReason = String(reason || "").trim();
    if (!cleanReason) throw new Error("A correction reason is required.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["costing", "activityLog"], "readwrite");
      const store = transaction.objectStore("costing");
      const logs = transaction.objectStore("activityLog");
      const request = store.getAll();
      let created = null;
      request.onsuccess = () => {
        const rows = request.result || [];
        const previous = rows.find(item => item.id === recordId);
        if (!previous || previous.status !== "approved") { transaction.abort(); reject(new Error("The approved costing could not be found. Refresh and try again.")); return; }
        if (previous.isCurrent === false) { transaction.abort(); reject(new Error("Only the latest approved version can be reopened.")); return; }
        const versions = rows.filter(item => item.jobCardId === previous.jobCardId);
        const version = Math.max(1, ...versions.map(item => Number(item.version) || 1)) + 1;
        const now = new Date().toISOString();
        const newId = "cost-" + previous.jobCardId + "-v" + version;
        if (rows.some(item => item.id === newId)) { transaction.abort(); reject(new Error("This costing revision already exists. Refresh and try again.")); return; }
        store.put({ ...previous, isCurrent: false, supersededBy: newId, supersededAt: now });
        created = { ...previous, id: newId, version, revisionOf: previous.id, isCurrent: true, status: "needs_changes", returnReason: cleanReason, reopenedReason: cleanReason, reopenedAt: now, approvedAt: null, savedAt: now, updatedAt: now };
        store.add(created);
        logs.add({ id: "activity-" + Date.now() + "-cost-revision-" + Math.random().toString(36).slice(2, 9), action: "created", section: "costing", recordId: String(newId), recordLabel: String(previous.jobCardNumber || previous.jobCardId), timestamp: now, notes: "Costing revision " + version + " created from approved version " + (previous.version || 1) + ". Reason: " + cleanReason });
      };
      request.onerror = () => { try { transaction.abort(); } catch (_) {} reject(request.error || new Error("Could not load costing history.")); };
      transaction.oncomplete = () => { resolve(created); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error)); };
      transaction.onerror = () => reject(transaction.error || new Error("The costing revision could not be saved."));
      transaction.onabort = () => reject(transaction.error || new Error("Costing revision was cancelled. No partial changes were saved."));
    });
  }

  async function completeJobCard(jobCard, completion) {
    if (!jobCard || !jobCard.id || !completion) throw new Error("A Job Card and final inspection result are required.");
    const quantity = Number(completion.acceptedPieces);
    if (!Number.isSafeInteger(quantity) || quantity < 0) throw new Error("Accepted finished quantity must be a whole number of PCS, zero or more.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["jobCards", "workOrders", "finishedStockMovements", "activityLog"], "readwrite");
      const jobs = tx.objectStore("jobCards"), works = tx.objectStore("workOrders"), movements = tx.objectStore("finishedStockMovements"), logs = tx.objectStore("activityLog");
      const request = jobs.get(jobCard.id), worksRequest = works.getAll();
      let current = null, workRows = null, pending = 2, result = null, failure = null, settled = false;
      const fail = error => { if (settled || failure) return; failure = error instanceof Error ? error : new Error(String(error)); try { tx.abort(); } catch (_) {} };
      const finish = () => {
        if (--pending !== 0 || failure) return;
        try {
          if (!current) throw new Error("Job Card not found.");
          if (current.status === "completed") throw new Error("This Job Card is already completed. Reopen it before completing it again.");
          if (current.status === "cancelled") throw new Error("A cancelled Job Card cannot be completed.");
          const required = (current.components || []).map((component, index) => ({ component, index })).filter(item => !item.component.optional);
          if (!required.length) throw new Error("This Job Card has no required components to complete.");
          const all = workRows || [];
          const jobHistory = all.filter(item => !item.cancelled && String(item.jobCardId) === String(current.id));
          jobHistory.forEach(work => {
            (Array.isArray(work.receipts) ? work.receipts : []).forEach(receipt => {
              if (!["Approved", "Needs rework"].includes(receipt.qualityStatus)) throw new Error("Complete every outstanding quality review across all production stages before completing this Job Card.");
              if (receipt.qualityStatus === "Needs rework" && !(work.isRework && work.reworkClosed) && (!receipt.reworkDispatchId || !receipt.reworkClosed)) throw new Error("Resolve and close every linked rework attempt across all production stages before completing this Job Card.");
            });
          });
          let calculated = Number(current.plannedPieces) || 0;
          const componentSummary = [];
          required.forEach(({ component, index }) => {
            const history = all.filter(item => !item.cancelled && !item.isRework && String(item.jobCardId) === String(current.id) && Number(item.componentIndex) === index).sort((a,b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
            if (!history.length) throw new Error("The required component " + (component.name || (index + 1)) + " has no dispatch history; this Job Card cannot be completed.");
            const finalProcess = String(history[history.length - 1].process || "").trim().toLowerCase();
            const finalRows = history.filter(item => String(item.process || "").trim().toLowerCase() === finalProcess);
            const accepted = finalRows.reduce((sum, work) => {
              const receipts = Array.isArray(work.receipts) ? work.receipts : [];
              if (receipts.some(receipt => !["Approved", "Needs rework"].includes(receipt.qualityStatus))) throw new Error("Complete the quality review for every receipt at the final " + (work.process || "production") + " stage of " + (component.name || "a component") + " before completing this Job Card.");
              receipts.forEach(receipt => {
                if (receipt.qualityStatus === "Needs rework" && !(work.isRework && work.reworkClosed)) {
                  if (!receipt.reworkDispatchId || !receipt.reworkClosed) throw new Error("Resolve and close the linked rework for " + (component.name || "a component") + " before completing this Job Card.");
                }
              });
              return sum + receipts.reduce((total, receipt) => total + (receipt.qualityStatus === "Approved" ? Number(receipt.acceptedPieces || 0) : receipt.qualityStatus === "Needs rework" ? Number(receipt.acceptedPieces || 0) + Number(receipt.reworkAcceptedPieces || 0) : 0), 0);
            }, 0);
            const dispatched = finalRows.reduce((sum, work) => sum + Number(work.sentPieces || 0), 0);
            if (accepted > dispatched) throw new Error("Accepted PCS exceed the dispatched quantity for " + (component.name || "a component") + ".");
            componentSummary.push({ componentIndex: index, componentName: component.name || "", acceptedPieces: accepted, dispatchedPieces: dispatched, process: finalRows[0]?.process || "" });
            calculated = Math.min(calculated, accepted);
          });
          const suppliedProcess = Number(completion.processAcceptedPieces);
          if (!Number.isSafeInteger(suppliedProcess) || suppliedProcess !== calculated) throw new Error("The accepted production quantity has changed or does not match the latest approved vendor returns. Refresh the Job Card and review it again.");
          if (quantity > calculated) throw new Error("Finished PCS cannot exceed the quantity accepted from vendors (" + calculated + " PCS).");
          const manualRejected = Number(completion.manualFinalRejectedPieces || 0);
          if (!Number.isSafeInteger(manualRejected) || manualRejected < 0 || manualRejected !== calculated - quantity) throw new Error("Final-inspection rejected PCS must exactly match the difference between vendor-accepted PCS and finished accepted PCS.");
          if (quantity < Number(current.plannedPieces || 0) && (!String(completion.shortageReason || "").trim() || completion.vendorConfirmed !== true)) throw new Error("A shortage requires a reason and confirmation that no further pieces are expected from vendors.");
          const now = new Date().toISOString();
          const savedCompletion = { ...completion, acceptedPieces: quantity, processAcceptedPieces: calculated, componentQuantities: componentSummary, completedAt: completion.completedAt || now };
          result = { ...current, completion: savedCompletion, status: "completed", updatedAt: now };
          jobs.put(result);
          const movementId = "fg-complete-" + current.id + "-" + now;
          movements.add({ id: movementId, movementType: "addition", quantityPieces: quantity, jobCardId: current.id, jobCardNumber: current.jobCardNumber || "", designName: current.designName || "", movementDate: now.slice(0,10), sourceType: "job_completion", sourceId: current.id, reason: "Accepted PCS passed final inspection.", createdAt: now });
          logs.add({ id: "activity-" + Date.now() + "-fg-add-" + Math.random().toString(36).slice(2,9), action: "created", section: "finishedStockMovements", recordId: movementId, recordLabel: String(current.designName || current.jobCardNumber || current.id), timestamp: now, notes: "Added " + quantity + " accepted PCS to finished stock after final inspection." });
        } catch (error) { fail(error); }
      };
      request.onsuccess = () => { current = request.result || null; finish(); };
      worksRequest.onsuccess = () => { workRows = worksRequest.result || []; finish(); };
      request.onerror = () => fail(request.error || new Error("Could not load Job Card."));
      worksRequest.onerror = () => fail(worksRequest.error || new Error("Could not verify vendor dispatch and receipt history."));
      tx.oncomplete = () => { if (settled) return; settled = true; resolve(result); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error)); };
      tx.onerror = () => { if (!settled) { settled = true; reject(failure || tx.error || new Error("Job Card completion could not be saved.")); } };
      tx.onabort = () => { if (!settled) { settled = true; reject(failure || tx.error || new Error("Job Card completion was cancelled. No partial changes were saved.")); } };
    });
  }

  async function reopenCompletedJobCard(jobCardId) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["jobCards", "costing", "finishedStockMovements", "activityLog"], "readwrite");
      const jobs = transaction.objectStore("jobCards");
      const costing = transaction.objectStore("costing");
      const finishedMovements = transaction.objectStore("finishedStockMovements");
      const logs = transaction.objectStore("activityLog");
      const jobRequest = jobs.get(jobCardId);
      const costingRequest = costing.getAll();
      const finishedRowsRequest = finishedMovements.getAll();
      let job = null, costingRows = null, finishedRows = null, pending = 3, result = null, settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        try { transaction.abort(); } catch (_) {}
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const finish = () => {
        if (--pending !== 0 || settled) return;
        if (!job) { fail(new Error("The Job Card could not be found. Refresh and try again.")); return; }
        if (job.status !== "completed") { fail(new Error("Only a completed Job Card can be reopened. Refresh and try again.")); return; }
        const hasJobLedger = (finishedRows || []).some(item => String(item.jobCardId) === String(job.id));
        const reversalQuantity = Math.max(0, Number(job.completion && job.completion.acceptedPieces) || 0);
        const currentDesignBalance = (finishedRows || []).filter(item => String(item.designName || "Unnamed design") === String(job.designName || "Unnamed design")).reduce((sum, item) => sum + Number(item.quantityPieces || 0), 0);
        const availableBeforeReversal = currentDesignBalance + (hasJobLedger ? 0 : reversalQuantity);
        if (availableBeforeReversal - reversalQuantity < 0) {
          fail(new Error("This Job Card cannot be reopened because finished stock for " + (job.designName || "this design") + " has only " + Math.max(0, availableBeforeReversal) + " PCS available, but reopening would reverse " + reversalQuantity + " PCS. Correct the finished stock balance first. No changes were saved."));
          return;
        }
        const linkedCostings = (costingRows || []).filter(item => item.jobCardId === jobCardId);
        const currentApproved = linkedCostings
          .filter(item => item.status === "approved" && item.isCurrent !== false)
          .sort((a, b) => (Number(b.version) || 1) - (Number(a.version) || 1))[0] || null;
        const now = new Date().toISOString();
        let revision = null;
        if (currentApproved) {
          const version = Math.max(1, ...linkedCostings.map(item => Number(item.version) || 1)) + 1;
          const newId = "cost-" + jobCardId + "-v" + version;
          if (linkedCostings.some(item => item.id === newId)) {
            fail(new Error("The next costing revision already exists. Refresh and try again."));
            return;
          }
          costing.put({ ...currentApproved, isCurrent: false, supersededBy: newId, supersededAt: now });
          const reason = "Job Card reopened for production correction.";
          revision = {
            ...currentApproved,
            id: newId,
            version,
            revisionOf: currentApproved.id,
            isCurrent: true,
            status: "needs_changes",
            returnReason: reason,
            reopenedReason: reason,
            reopenedAt: now,
            approvedAt: null,
            savedAt: now,
            updatedAt: now
          };
          costing.add(revision);
          logs.add({
            id: "activity-" + Date.now() + "-cost-revision-" + Math.random().toString(36).slice(2, 9),
            action: "created",
            section: "costing",
            recordId: String(newId),
            recordLabel: String(currentApproved.jobCardNumber || currentApproved.jobCardId),
            timestamp: now,
            notes: "Costing version " + version + " automatically created because the completed Job Card was reopened. Previous approved version " + (currentApproved.version || 1) + " remains in history."
          });
        }
        const history = [...(job.completionHistory || [])];
        if (job.completion) {
          history.push(job.completion);
          if (!hasJobLedger) {
            finishedMovements.add({ id: "legacy-fg-" + job.id, movementType: "addition", quantityPieces: reversalQuantity, jobCardId: job.id, jobCardNumber: job.jobCardNumber || "", designName: job.designName || "", movementDate: job.completion.completedAt || job.jobDate || now.slice(0,10), sourceType: "legacy_completion", sourceId: job.id, reason: "Existing completed Job Card carried forward before reopening.", createdAt: now });
          }
          const reversalId = "fg-reopen-" + job.id + "-" + (job.completion.completedAt || now);
          finishedMovements.add({ id: reversalId, movementType: "deduction", quantityPieces: -Math.abs(Number(job.completion.acceptedPieces) || 0), jobCardId: job.id, jobCardNumber: job.jobCardNumber || "", designName: job.designName || "", movementDate: now.slice(0,10), sourceType: "job_reopen", sourceId: job.id, reason: "Finished stock reversed because the Job Card was reopened.", createdAt: now });
          logs.add({ id: "activity-" + Date.now() + "-fg-reversal-" + Math.random().toString(36).slice(2,9), action: "created", section: "finishedStockMovements", recordId: String(reversalId), recordLabel: String(job.designName || job.jobCardNumber || job.id), timestamp: now, notes: "Removed " + (Number(job.completion.acceptedPieces)||0) + " PCS from finished stock because the Job Card was reopened." });
        }
        const reopenedJob = {
          ...job,
          status: "open",
          completion: null,
          completionHistory: history,
          reopenedAt: now,
          updatedAt: now
        };
        jobs.put(reopenedJob);
        logs.add({
          id: "activity-" + Date.now() + "-job-reopened-" + Math.random().toString(36).slice(2, 9),
          action: "updated",
          section: "jobCards",
          recordId: String(job.id),
          recordLabel: String(job.jobCardNumber || job.id),
          timestamp: now,
          notes: revision
            ? "Completed Job Card reopened for correction. A new costing revision was created; the previous approved costing remains historical."
            : "Completed Job Card reopened for correction. No current approved costing needed a revision."
        });
        result = { jobCard: reopenedJob, costingRevision: revision };
      };
      jobRequest.onsuccess = () => { job = jobRequest.result || null; finish(); };
      costingRequest.onsuccess = () => { costingRows = costingRequest.result || []; finish(); };
      finishedRowsRequest.onsuccess = () => { finishedRows = finishedRowsRequest.result || []; finish(); };
      jobRequest.onerror = () => fail(jobRequest.error || new Error("Could not load the Job Card."));
      costingRequest.onerror = () => fail(costingRequest.error || new Error("Could not load costing history."));
      finishedRowsRequest.onerror = () => fail(finishedRowsRequest.error || new Error("Could not load finished stock history."));
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(result);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error));
      };
      transaction.onerror = () => {
        if (!settled) { settled = true; reject(transaction.error || new Error("The Job Card could not be reopened.")); }
      };
      transaction.onabort = () => {
        if (!settled) { settled = true; reject(transaction.error || new Error("Reopening was cancelled. No partial changes were saved.")); }
      };
    });
  }


  function runAtomicWorkOrderChange(mutator) {
    return openDatabase().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(["workOrders", "activityLog", "vendors"], "readwrite");
      const works = tx.objectStore("workOrders");
      const logs = tx.objectStore("activityLog");
      const request = works.getAll();
      const vendorsRequest = tx.objectStore("vendors").getAll();
      let result, vendorRows = null, failure = null, settled = false, pending = 2;
      const fail = error => {
        if (failure) return;
        failure = error instanceof Error ? error : new Error(String(error));
        try { tx.abort(); } catch (_) {}
      };
      const run = () => {
        if (pending !== 0 || failure) return;
        try { result = mutator(request.result || [], works, logs, vendorRows || []); }
        catch (error) { fail(error); }
      };
      request.onsuccess = () => { pending--; run(); };
      vendorsRequest.onsuccess = () => { vendorRows = vendorsRequest.result || []; pending--; run(); };
      request.onerror = () => fail(request.error || new Error("Could not load challan history."));
      vendorsRequest.onerror = () => fail(vendorsRequest.error || new Error("Could not load the Vendor Register."));
      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(result);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error));
      };
      tx.onerror = () => {
        if (settled) return;
        settled = true;
        reject(failure || tx.error || new Error("The connected challan records could not be saved."));
      };
      tx.onabort = () => {
        if (settled) return;
        settled = true;
        reject(failure || tx.error || new Error("The change was cancelled. No partial changes were saved."));
      };
    }));
  }

  function reviewedReceiptTotals(receipts) {
    return (receipts || []).reduce((totals, item) => {
      if (item.qualityStatus === "Approved" || item.qualityStatus === "Needs rework") {
        totals.accepted += Number(item.acceptedPieces || 0);
        totals.rejected += Number(item.rejectedPieces || 0);
      }
      return totals;
    }, { accepted: 0, rejected: 0 });
  }

  function reworkActivity(logs, action, record, notes, now) {
    logs.add({
      id: "activity-" + Date.now() + "-rework-" + Math.random().toString(36).slice(2, 9),
      action, section: "workOrders", recordId: String(record.id),
      recordLabel: String(record.challanNumber || record.id), timestamp: now, notes
    });
  }

  function createReworkDispatchWithLink(reworkRecord) {
    if (!reworkRecord || !reworkRecord.id) return Promise.reject(new Error("A rework challan needs a unique ID."));
    return runAtomicWorkOrderChange((rows, works, logs, vendors) => {
      if (rows.some(item => item.id === reworkRecord.id)) throw new Error("This rework challan already exists.");
      const original = rows.find(item => item.id === reworkRecord.parentWorkOrderId);
      if (!original) throw new Error("The original challan could not be found. Refresh and try again.");
      if (original.cancelled) throw new Error("A cancelled challan cannot create a rework dispatch.");
      if (original.isRework) throw new Error("A rework challan cannot create another rework attempt. Each original receipt is allowed one rework attempt only.");
      if (reworkRecord.isRework !== true || String(reworkRecord.jobCardId) !== String(original.jobCardId) || Number(reworkRecord.componentIndex) !== Number(original.componentIndex) || String(reworkRecord.process || "").trim().toLowerCase() !== String(original.process || "").trim().toLowerCase()) throw new Error("The rework challan must remain linked to the same design, component and production stage as its original challan.");
      const reworkVendor = vendors.find(item => String(item.id) === String(reworkRecord.vendorId));
      if (!reworkVendor || reworkVendor.active === false) throw new Error("Choose an active registered vendor for the rework challan.");
      const reworkDate = String(reworkRecord.dispatchDate || "");
      const parsedReworkDate = new Date(reworkDate + "T00:00:00");
      const reworkDateParts = reworkDate.split("-").map(Number);
      if (!reworkRecord.vendorId || !String(reworkRecord.challanNumber || "").trim() || reworkDate.length !== 10 || reworkDate[4] !== "-" || reworkDate[7] !== "-" || !reworkDate.slice(0,4).split("").every(ch=>ch>="0"&&ch<="9") || !reworkDate.slice(5,7).split("").every(ch=>ch>="0"&&ch<="9") || !reworkDate.slice(8,10).split("").every(ch=>ch>="0"&&ch<="9") || !Number.isFinite(parsedReworkDate.getTime()) || parsedReworkDate.getFullYear()<1000 || parsedReworkDate.getFullYear() !== reworkDateParts[0] || parsedReworkDate.getMonth() + 1 !== reworkDateParts[1] || parsedReworkDate.getDate() !== reworkDateParts[2]) throw new Error("The rework challan needs a vendor, physical challan number and valid dispatch date.");
      const receipt = (original.receipts || []).find(item => item.id === reworkRecord.parentReceiptId);
      if (!receipt) throw new Error("The original receipt could not be found. No rework challan was created.");
      const rejected = Number(receipt.rejectedPieces || 0);
      if (receipt.qualityStatus !== "Needs rework" || !Number.isSafeInteger(rejected) || rejected < 1) {
        throw new Error("Only a receipt marked Needs rework with rejected PCS can be sent again.");
      }
      if (receipt.reworkDispatchId || receipt.reworkClosed) throw new Error("This receipt has already used or closed its one rework attempt.");
      if (Number(reworkRecord.sentPieces) !== rejected) throw new Error("The rework quantity no longer matches the rejected PCS. Refresh and try again.");
      const reworkFyStart=parsedReworkDate.getMonth()>=3?parsedReworkDate.getFullYear():parsedReworkDate.getFullYear()-1;
      const duplicatePhysicalNumber=rows.some(item=>{
        if(item.cancelled||String(item.id)===String(original.id))return false;
        if(String(item.challanNumber||"").trim().toLowerCase()!==String(reworkRecord.challanNumber||"").trim().toLowerCase())return false;
        if(String(item.process||"").trim().toLowerCase()!==String(original.process||"").trim().toLowerCase())return false;
        if(String(item.vendorId||"")===String(reworkVendor.id))return false;
        const itemDate=new Date(String(item.dispatchDate||"").slice(0,10)+"T00:00:00");
        const itemFy=Number.isInteger(Number(item.financialYearStart))?Number(item.financialYearStart):Number.isFinite(itemDate.getTime())?(itemDate.getMonth()>=3?itemDate.getFullYear():itemDate.getFullYear()-1):-1;
        return itemFy===reworkFyStart;
      });
      if(duplicatePhysicalNumber)throw new Error("That physical challan number is already used by a different vendor for this work stage in the same financial year.");
      const now = new Date().toISOString();
      const rework = { ...reworkRecord, vendorId: reworkVendor.id, vendorName: reworkVendor.name || "", financialYearStart: reworkFyStart, createdAt: reworkRecord.createdAt || now, updatedAt: now };
      const updatedReceipt = { ...receipt, reworkDispatchId: rework.id, reworkChallanNumber: rework.challanNumber, reworkVendorName: rework.vendorName, reworkClosed: false };
      const updatedOriginal = { ...original, receipts: (original.receipts || []).map(item => item.id === receipt.id ? updatedReceipt : item), updatedAt: now };
      works.add(rework);
      works.put(updatedOriginal);
      reworkActivity(logs, "created", rework, "One permitted rework challan created and linked to original receipt " + receipt.id + ".", now);
      reworkActivity(logs, "updated", updatedOriginal, "Original receipt linked to rework challan " + rework.id + ".", now);
      return rework;
    });
  }

  function addWorkOrderReceiptWithRework(workOrderId, receiptRecord) {
    if (!receiptRecord || !receiptRecord.id) return Promise.reject(new Error("A receipt needs a unique ID."));
    return runAtomicWorkOrderChange((rows, works, logs) => {
      const workOrder = rows.find(item => item.id === workOrderId);
      if (!workOrder) throw new Error("The challan could not be found. Refresh and try again.");
      if ((workOrder.receipts || []).some(item => item.id === receiptRecord.id)) throw new Error("This receipt already exists.");
      const received = Number(receiptRecord.receivedPieces);
      const accepted = Number(receiptRecord.acceptedPieces);
      const rejected = Number(receiptRecord.rejectedPieces);
      const alreadyReceived = (workOrder.receipts || []).reduce((sum, item) => sum + Number(item.receivedPieces || 0), 0);
      if (workOrder.cancelled) throw new Error("A cancelled challan cannot receive new pieces.");
      if (workOrder.isRework && workOrder.reworkClosed) throw new Error("This rework challan is closed; no further pieces can be received.");
      if (!Number.isSafeInteger(received) || received < 1 || alreadyReceived + received > Number(workOrder.sentPieces || 0)) {
        throw new Error("Received PCS must be a whole number and cannot exceed the pending quantity on this challan.");
      }
      if (!Number.isSafeInteger(accepted) || !Number.isSafeInteger(rejected) || accepted < 0 || rejected < 0 || accepted + rejected !== received) {
        throw new Error("Accepted and rejected PCS must be whole numbers and must add up to the received quantity.");
      }
      const receiptDate = String(receiptRecord.receiptDate || "");
      const parsedReceiptDate = new Date(receiptDate + "T00:00:00");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(receiptDate) || Number.isNaN(parsedReceiptDate.getTime()) || parsedReceiptDate.getFullYear()!==Number(receiptDate.slice(0,4)) || parsedReceiptDate.getMonth()+1!==Number(receiptDate.slice(5,7)) || parsedReceiptDate.getDate()!==Number(receiptDate.slice(8,10))) {
        throw new Error("Enter a valid receipt date.");
      }
      const now = new Date().toISOString();
      if (receiptRecord.qualityStatus && receiptRecord.qualityStatus !== "Pending review") throw new Error("A new receipt must remain pending until a separate quality review is completed.");
      const savedReceipt = { ...receiptRecord, qualityStatus: "Pending review" };
      const updatedWorkOrder = { ...workOrder, receipts: [...(workOrder.receipts || []), savedReceipt], updatedAt: now };
      works.put(updatedWorkOrder);
      reworkActivity(logs, "updated", updatedWorkOrder, "Receipt " + receiptRecord.id + " recorded (" + received + " PCS).", now);
      if (workOrder.isRework) {
        const parent = rows.find(item => item.id === workOrder.parentWorkOrderId);
        if (!parent) throw new Error("The original challan linked to this rework could not be found. No receipt was saved.");
        const parentReceipt = (parent.receipts || []).find(item => item.id === workOrder.parentReceiptId);
        if (!parentReceipt || parentReceipt.reworkDispatchId !== workOrder.id) throw new Error("The original receipt link is missing or inconsistent. No receipt was saved.");
        if (parentReceipt.reworkClosed) throw new Error("The original receipt's rework attempt is already closed. No further pieces can be received.");
        const totalReturned = updatedWorkOrder.receipts.reduce((sum, item) => sum + Number(item.receivedPieces || 0), 0);
        const reviewedTotals = reviewedReceiptTotals(updatedWorkOrder.receipts);
        const totalAccepted = reviewedTotals.accepted;
        const totalRejected = reviewedTotals.rejected;
        const updatedParent = {
          ...parent,
          receipts: parent.receipts.map(item => item.id === parentReceipt.id ? {
            ...item, reworkStatus: totalReturned >= Number(workOrder.sentPieces || 0) ? "Returned" : "In progress",
            reworkReturnedPieces: totalReturned, reworkAcceptedPieces: totalAccepted,
            reworkRejectedPieces: totalRejected, reworkReceiptWorkOrderId: workOrder.id,
            reworkReviewedAt: now
          } : item),
          updatedAt: now
        };
        works.put(updatedParent);
        reworkActivity(logs, "updated", updatedParent, "Original receipt totals updated with the rework receipt.", now);
      }
      return receiptRecord;
    });
  }

  function updateReceiptReviewWithRework(workOrderId, receiptId, status) {
    if (!["Approved", "Needs rework"].includes(status)) return Promise.reject(new Error("Choose a valid quality review status."));
    return runAtomicWorkOrderChange((rows, works, logs) => {
      const workOrder = rows.find(item => item.id === workOrderId);
      if (!workOrder) throw new Error("The challan could not be found. Refresh and try again.");
      const reviewed = (workOrder.receipts || []).find(item => item.id === receiptId);
      if (!reviewed) throw new Error("The receipt could not be found. Refresh and try again.");
      if (workOrder.cancelled) throw new Error("A cancelled challan cannot receive a quality review.");
      if (workOrder.isRework && workOrder.reworkClosed) throw new Error("This rework challan is closed; its quality reviews cannot be changed.");
      if (reviewed.qualityStatus && reviewed.qualityStatus !== "Pending review") throw new Error("This receipt has already been reviewed. Use the correction or linked rework process instead.");
      if (status === "Needs rework" && (!Number.isSafeInteger(Number(reviewed.rejectedPieces)) || Number(reviewed.rejectedPieces) < 1)) throw new Error("A receipt needs at least one rejected piece before it can be marked for rework.");
      const now = new Date().toISOString();
      const updatedReceipt = { ...reviewed, qualityStatus: status, reviewedAt: now };
      const updatedWorkOrder = { ...workOrder, receipts: workOrder.receipts.map(item => item.id === receiptId ? updatedReceipt : item), updatedAt: now };
      works.put(updatedWorkOrder);
      reworkActivity(logs, "updated", updatedWorkOrder, "Receipt " + receiptId + " quality review set to " + status + ".", now);
      if (workOrder.isRework) {
        const parent = rows.find(item => item.id === workOrder.parentWorkOrderId);
        if (!parent) throw new Error("The original challan linked to this rework receipt could not be found. No review was saved.");
        const parentReceipt = (parent.receipts || []).find(item => item.id === workOrder.parentReceiptId);
        if (!parentReceipt || parentReceipt.reworkDispatchId !== workOrder.id) throw new Error("The original receipt link is missing or inconsistent. No review was saved.");
        if (parentReceipt.reworkClosed) throw new Error("The original receipt's rework attempt is already closed. No review was saved.");
        const totalReturned = updatedWorkOrder.receipts.reduce((sum, item) => sum + Number(item.receivedPieces || 0), 0);
        const reviewedTotals = reviewedReceiptTotals(updatedWorkOrder.receipts);
        const totalAccepted = reviewedTotals.accepted;
        const totalRejected = reviewedTotals.rejected;
        const updatedParent = { ...parent, receipts: parent.receipts.map(item => item.id === parentReceipt.id ? {
          ...item, reworkStatus: status, reworkReturnedPieces: totalReturned,
          reworkAcceptedPieces: totalAccepted, reworkRejectedPieces: totalRejected,
          reworkReviewedAt: now, reworkReceiptWorkOrderId: workOrder.id
        } : item), updatedAt: now };
        works.put(updatedParent);
        reworkActivity(logs, "updated", updatedParent, "Original receipt rework quality summary synchronized to " + status + ".", now);
      }
      return updatedReceipt;
    });
  }

  function closeReworkWithHistory(originalWorkOrderId, receiptId) {
    return runAtomicWorkOrderChange((rows, works, logs) => {
      const original = rows.find(item => item.id === originalWorkOrderId);
      if (!original) throw new Error("The original challan could not be found. Refresh and try again.");
      const receipt = (original.receipts || []).find(item => item.id === receiptId);
      if (!receipt || !receipt.reworkDispatchId) throw new Error("The linked rework receipt could not be found.");
      if (receipt.reworkClosed) throw new Error("This rework has already been closed.");
      const rework = rows.find(item => item.id === receipt.reworkDispatchId);
      if (!rework || rework.parentWorkOrderId !== original.id || rework.parentReceiptId !== receipt.id) {
        throw new Error("The linked rework challan is missing or inconsistent. Nothing was closed.");
      }
      if ((rework.receipts || []).some(item => !["Approved", "Needs rework"].includes(item.qualityStatus))) throw new Error("Review every returned rework receipt before closing this attempt.");
      const returned = (rework.receipts || []).reduce((sum, item) => sum + Number(item.receivedPieces || 0), 0);
      const returnedRejected = (rework.receipts || []).reduce((sum, item) => sum + Number(item.rejectedPieces || 0), 0);
      const outstanding = Math.max(0, Number(rework.sentPieces || 0) - returned);
      const finalRejected = returnedRejected + outstanding;
      const now = new Date().toISOString();
      const updatedOriginal = { ...original, receipts: original.receipts.map(item => item.id === receiptId ? {
        ...item, reworkClosed: true, reworkClosedAt: now,
        reworkFinalRejectedPieces: finalRejected, reworkUnreturnedPieces: outstanding,
        reworkReturnedPieces: returned, reworkRejectedPieces: finalRejected, reworkStatus: "Closed"
      } : item), updatedAt: now };
      const updatedRework = { ...rework, reworkClosed: true, reworkClosedAt: now, reworkFinalRejectedPieces: finalRejected, reworkUnreturnedPieces: outstanding, updatedAt: now };
      works.put(updatedOriginal);
      works.put(updatedRework);
      reworkActivity(logs, "updated", updatedOriginal, "Rework closed. " + returnedRejected + " returned rejected PCS and " + outstanding + " unreturned PCS marked finally rejected (" + finalRejected + " total).", now);
      reworkActivity(logs, "updated", updatedRework, "Linked rework challan closed with original receipt. Final rejected PCS: " + finalRejected + ".", now);
      return { outstanding, returned, returnedRejected, finalRejected };
    });
  }

  async function correctWorkOrderReceipt(workOrderId, receiptId, correction, reason) {
    const cleanReason = String(reason || "").trim();
    if (!cleanReason) throw new Error("A correction reason is required.");
    const receivedPieces = Number(correction?.receivedPieces);
    const acceptedPieces = Number(correction?.acceptedPieces);
    const rejectedPieces = Number(correction?.rejectedPieces);
    const receiptDateValue = String(correction?.receiptDate || "");
    const receiptDateParsed = new Date(receiptDateValue + "T00:00:00");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receiptDateValue) || Number.isNaN(receiptDateParsed.getTime()) || receiptDateParsed.getFullYear()!==Number(receiptDateValue.slice(0,4)) || receiptDateParsed.getMonth()+1!==Number(receiptDateValue.slice(5,7)) || receiptDateParsed.getDate()!==Number(receiptDateValue.slice(8,10))) throw new Error("Enter a valid receipt date.");
    if (![receivedPieces, acceptedPieces, rejectedPieces].every(Number.isSafeInteger) ||
        receivedPieces < 1 || acceptedPieces < 0 || rejectedPieces < 0 ||
        acceptedPieces + rejectedPieces !== receivedPieces) {
      throw new Error("Received, accepted and rejected quantities must be whole PCS, and accepted plus rejected must equal received.");
    }
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["workOrders", "activityLog"], "readwrite");
      const workOrders = transaction.objectStore("workOrders");
      const logs = transaction.objectStore("activityLog");
      const request = workOrders.getAll();
      let corrected = null, settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        try { transaction.abort(); } catch (_) {}
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      request.onsuccess = () => {
        const rows = request.result || [];
        const workOrder = rows.find(item => item.id === workOrderId);
        if (!workOrder) { fail(new Error("The challan could not be found. Refresh and try again.")); return; }
        if (workOrder.cancelled) { fail(new Error("A cancelled challan receipt cannot be corrected.")); return; }
        if (workOrder.isRework && workOrder.reworkClosed) { fail(new Error("A closed rework challan cannot be corrected.")); return; }
        const previousReceipt = (workOrder.receipts || []).find(item => item.id === receiptId);
        if (!previousReceipt) { fail(new Error("The receipt could not be found. Refresh and try again.")); return; }
        const totalOtherReceived = (workOrder.receipts || [])
          .filter(item => item.id !== receiptId)
          .reduce((sum, item) => sum + Number(item.receivedPieces || 0), 0);
        if (receivedPieces + totalOtherReceived > Number(workOrder.sentPieces || 0)) {
          fail(new Error("Corrected received PCS cannot exceed the remaining quantity on this challan."));
          return;
        }
        if (!workOrder.isRework && previousReceipt.reworkDispatchId &&
            (receivedPieces !== Number(previousReceipt.receivedPieces || 0) ||
             acceptedPieces !== Number(previousReceipt.acceptedPieces || 0) ||
             rejectedPieces !== Number(previousReceipt.rejectedPieces || 0))) {
          fail(new Error("This receipt already has a linked rework challan. Its quantities cannot be changed without first resolving that rework history. You can still correct its date, bill number and notes."));
          return;
        }
        const now = new Date().toISOString();
        const correctedValues = {
          receiptDate: String(correction.receiptDate),
          receivedPieces,
          acceptedPieces,
          rejectedPieces,
          billNumber: String(correction.billNumber || "").trim(),
          notes: String(correction.notes || "").trim()
        };
        const before = {
          receiptDate: previousReceipt.receiptDate || "",
          receivedPieces: Number(previousReceipt.receivedPieces || 0),
          acceptedPieces: Number(previousReceipt.acceptedPieces || 0),
          rejectedPieces: Number(previousReceipt.rejectedPieces || 0),
          billNumber: previousReceipt.billNumber || "",
          notes: previousReceipt.notes || ""
        };
        const history = [...(previousReceipt.correctionHistory || []), {
          correctedAt: now,
          reason: cleanReason,
          previous: before,
          corrected: correctedValues
        }];
        const updatedReceipt = { ...previousReceipt, ...correctedValues, correctionHistory: history, updatedAt: now };
        const updatedWorkOrder = {
          ...workOrder,
          receipts: (workOrder.receipts || []).map(item => item.id === receiptId ? updatedReceipt : item),
          updatedAt: now
        };
        if (!workOrder.isRework) {
          const processKey = String(workOrder.process || "").trim().toLowerCase();
          const componentWorks = rows.filter(item =>
            item && !item.cancelled && !item.isRework &&
            String(item.jobCardId) === String(workOrder.jobCardId) &&
            Number(item.componentIndex) === Number(workOrder.componentIndex)
          ).sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
          const groups = [];
          componentWorks.forEach(item => {
            const key = String(item.process || "").trim().toLowerCase();
            if (!groups.length || groups[groups.length - 1].key !== key) groups.push({ key, works: [] });
            groups[groups.length - 1].works.push(item);
          });
          const currentGroupIndex = groups.findIndex(group => group.works.some(item => item.id === workOrder.id));
          const nextGroup = currentGroupIndex >= 0 ? groups[currentGroupIndex + 1] : null;
          if (nextGroup) {
            const acceptedAtCurrentStage = groups[currentGroupIndex].works.reduce((sum, item) => {
              const source = item.id === workOrder.id ? updatedWorkOrder : item;
              return sum + (source.receipts || []).reduce((total, receipt) => {
                if (receipt.qualityStatus === "Approved") return total + Number(receipt.acceptedPieces || 0);
                if (receipt.qualityStatus === "Needs rework") return total + Number(receipt.acceptedPieces || 0) + Number(receipt.reworkAcceptedPieces || 0);
                return total;
              }, 0);
            }, 0);
            const alreadySentForward = nextGroup.works.reduce((sum, item) => sum + Number(item.sentPieces || 0), 0);
            if (acceptedAtCurrentStage < alreadySentForward) {
              fail(new Error("This receipt quantity cannot be reduced because " + alreadySentForward + " PCS have already been dispatched to the next process, while the corrected accepted total would be " + acceptedAtCurrentStage + " PCS. Correct the downstream dispatch first."));
              return;
            }
          }
        }
        workOrders.put(updatedWorkOrder);
        corrected = updatedReceipt;
        if (workOrder.isRework && workOrder.parentWorkOrderId && workOrder.parentReceiptId) {
          const parent = rows.find(item => item.id === workOrder.parentWorkOrderId);
          if (!parent) { fail(new Error("The original challan linked to this rework receipt could not be found. No correction was saved.")); return; }
          const parentReceipt = (parent.receipts || []).find(item => item.id === workOrder.parentReceiptId);
          if (!parentReceipt) { fail(new Error("The original receipt linked to this rework could not be found. No correction was saved.")); return; }
          if (parentReceipt.reworkClosed) { fail(new Error("The original receipt's rework attempt is already closed. No correction was saved.")); return; }
          const totalReturned = (updatedWorkOrder.receipts || []).reduce((sum, item) => sum + Number(item.receivedPieces || 0), 0);
          const reviewedTotals = reviewedReceiptTotals(updatedWorkOrder.receipts);
          const totalAccepted = reviewedTotals.accepted;
          const totalRejected = reviewedTotals.rejected;
          const parentReceipts = (parent.receipts || []).map(item => item.id === workOrder.parentReceiptId ? {
            ...item,
            reworkReturnedPieces: totalReturned,
            reworkAcceptedPieces: totalAccepted,
            reworkRejectedPieces: totalRejected,
            reworkStatus: totalReturned >= Number(workOrder.sentPieces || 0) ? "Returned" : "In progress",
            reworkReceiptWorkOrderId: workOrder.id,
            reworkReviewedAt: now
          } : item);
          workOrders.put({ ...parent, receipts: parentReceipts, updatedAt: now });
        }
        logs.add({
          id: "activity-" + Date.now() + "-receipt-correction-" + Math.random().toString(36).slice(2, 9),
          action: "corrected",
          section: "workOrders",
          recordId: String(workOrder.id),
          recordLabel: String(workOrder.challanNumber || workOrder.id),
          timestamp: now,
          notes: "Receipt " + receiptId + " corrected. Reason: " + cleanReason
        });
      };
      request.onerror = () => fail(request.error || new Error("Could not load challan and receipt history."));
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(corrected);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error));
      };
      transaction.onerror = () => {
        if (!settled) { settled = true; reject(transaction.error || new Error("Receipt correction could not be saved.")); }
      };
      transaction.onabort = () => {
        if (!settled) { settled = true; reject(transaction.error || new Error("Receipt correction was cancelled. No partial changes were saved.")); }
      };
    });
  }

  async function approveCostingVersion(recordId) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["costing", "activityLog"], "readwrite");
      const store = transaction.objectStore("costing");
      const logs = transaction.objectStore("activityLog");
      const request = store.getAll();
      let approved = null;
      request.onsuccess = () => {
        const rows = request.result || [];
        const record = rows.find(item => item.id === recordId);
        if (!record || (record.status !== "draft" && record.status !== "needs_changes")) { transaction.abort(); reject(new Error("This costing is no longer waiting for approval. Refresh and try again.")); return; }
        if (record.isCurrent === false) { transaction.abort(); reject(new Error("Only the current costing revision can be approved.")); return; }
        const now = new Date().toISOString();
        rows.filter(item => item.jobCardId === record.jobCardId && item.id !== record.id && item.status === "approved" && item.isCurrent !== false).forEach(item => {
          store.put({ ...item, isCurrent: false, supersededBy: record.id, supersededAt: now });
        });
        approved = { ...record, version: Number(record.version) || 1, isCurrent: true, status: "approved", approvedAt: now, updatedAt: now, returnReason: "" };
        store.put(approved);
        logs.add({ id: "activity-" + Date.now() + "-cost-approved-" + Math.random().toString(36).slice(2, 9), action: "approved", section: "costing", recordId: String(record.id), recordLabel: String(record.jobCardNumber || record.jobCardId), timestamp: now, notes: "Costing version " + approved.version + " approved." });
      };
      request.onerror = () => { try { transaction.abort(); } catch (_) {} reject(request.error || new Error("Could not load costing history.")); };
      transaction.oncomplete = () => { resolve(approved); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error)); };
      transaction.onerror = () => reject(transaction.error || new Error("The costing approval could not be saved."));
      transaction.onabort = () => reject(transaction.error || new Error("Costing approval was cancelled. No partial changes were saved."));
    });
  }

  async function savePurchaseWithStock(record, isNew) {
    if (!record || !record.id || !record.materialId) throw new Error("A purchase must have an ID and material.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["purchases", "purchaseAllocations", "stockMovements", "activityLog"], "readwrite");
      const purchases = transaction.objectStore("purchases"), allocations = transaction.objectStore("purchaseAllocations");
      const movements = transaction.objectStore("stockMovements"), logs = transaction.objectStore("activityLog");
      const previousRequest = purchases.get(record.id);
      previousRequest.onsuccess = () => {
        const previous = previousRequest.result || null;
        if (isNew && previous) { transaction.abort(); reject(new Error("This purchase already exists.")); return; }
        if (previous && previous.unusedBalanceRemoved) { transaction.abort(); reject(new Error("This purchase has already had its unused balance removed. Keep its original purchase record unchanged to protect consumption and costing history.")); return; }
        const allocationRequest = allocations.getAll();
        allocationRequest.onsuccess = () => {
          const linked = (allocationRequest.result || []).filter(a => a.purchaseId === record.id);
          const allocated = linked.reduce((sum,a)=>sum+Number(a.allocatedQuantity||0),0);
          const consumedMetres = linked.reduce((sum,a)=>sum+Number(a.consumedMetres||0),0);
          const consumedPieces = linked.reduce((sum,a)=>sum+Number(a.consumedQuantity||0),0);
          const previousRate = Number(previous?.ratePerMetre ?? previous?.unitRate ?? 0);
          const nextRate = Number(record.ratePerMetre ?? record.unitRate ?? 0);
          const previousCut = Number(previous?.cutPerPiece || 0);
          const nextCut = Number(record.cutPerPiece || 0);
          if ((consumedMetres > 0.0001 || consumedPieces > 0.0001) && (Math.abs(nextRate - previousRate) > 0.000001 || Math.abs(nextCut - previousCut) > 0.000001)) {
            transaction.abort();
            reject(new Error("This purchase has already been consumed in production. Its rate and CUT are locked so existing material costing and consumption history cannot change."));
            return;
          }
          if (linked.length && (String(previous?.materialId||record.materialId)!==String(record.materialId) || Number(record.quantity)<allocated || Number(record.cutPerPiece||0)*allocated+0.0001<consumedMetres)) {
            transaction.abort(); reject(new Error("This purchase is already allocated. Keep its material and quantity at or above the allocated amount, and do not reduce CUT below the material already consumed.")); return;
          }
          purchases.put(record);
          linked.forEach(allocation=>{
            const metres=Number((Number(allocation.allocatedQuantity||0)*Number(record.cutPerPiece||0)).toFixed(3));
            allocations.put({...allocation,materialId:record.materialId,materialName:record.materialName,allocatedMetres:metres,allocatedAmount:Number((metres*Number(record.ratePerMetre??record.unitRate??0)).toFixed(2)),updatedAt:new Date().toISOString()});
          });
          const movement = {id:"purchase-"+record.id,movementType:"purchase",materialId:record.materialId,materialName:record.materialName||"",quantityMetres:Number(record.totalMaterialMetres||0),sourceId:record.id,sourceType:"purchase",movementDate:record.purchaseDate||new Date().toISOString().slice(0,10),notes:"Purchase from "+(record.supplierName||"supplier"),createdAt:previous?(previous.createdAt||new Date().toISOString()):new Date().toISOString(),updatedAt:new Date().toISOString()};
          movements.put(movement);
          logs.add({id:"activity-"+Date.now()+"-"+Math.random().toString(36).slice(2,9),action:previous?"updated":"created",section:"purchases",recordId:String(record.id),recordLabel:String(record.materialName||record.id),timestamp:new Date().toISOString(),...(previous?{notes:auditChangeNotes(previous,record,"Purchase updated.")}:{notes:"Purchase recorded."})});
        };
        allocationRequest.onerror=()=>{transaction.abort();reject(allocationRequest.error||new Error("Could not check purchase allocations."));};
      };
      previousRequest.onerror=()=>reject(previousRequest.error||new Error("Could not check the existing purchase."));
      transaction.oncomplete=()=>{resolve(record);maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup could not be created:",error));};
      transaction.onerror=()=>reject(transaction.error||new Error("Purchase and stock could not be saved."));
      transaction.onabort=()=>reject(transaction.error||new Error("Purchase update was cancelled."));
    });
  }

  async function savePurchasesWithStock(records) {
    if (!Array.isArray(records) || records.length === 0) throw new Error("At least one purchase allocation is required.");
    const seenIds = new Set();
    for (const record of records) {
      if (!record || !record.id || !record.materialId) throw new Error("Every purchase allocation must have an ID and material.");
      if (seenIds.has(String(record.id))) throw new Error("The same purchase allocation appears more than once.");
      seenIds.add(String(record.id));
      if (!Number.isSafeInteger(Number(record.quantity)) || Number(record.quantity) < 1) throw new Error("Purchase pieces must be whole numbers greater than zero.");
      if (!Number.isFinite(Number(record.cutPerPiece)) || Number(record.cutPerPiece) < 0) throw new Error("Every purchase allocation must have a valid CUT.");
      if (!Number.isFinite(Number(record.totalMaterialMetres)) || Number(record.totalMaterialMetres) < 0 || !Number.isFinite(Number(record.totalAmount)) || Number(record.totalAmount) < 0) throw new Error("Purchase metres and amount must be valid numbers.");
    }
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["purchases", "purchaseAllocations", "stockMovements", "activityLog"], "readwrite");
      const purchases = transaction.objectStore("purchases");
      const allocations = transaction.objectStore("purchaseAllocations");
      const movements = transaction.objectStore("stockMovements");
      const logs = transaction.objectStore("activityLog");
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        try { transaction.abort(); } catch (_) {}
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const purchaseRequest = purchases.getAll();
      const allocationRequest = allocations.getAll();
      let purchaseRows = null, allocationRows = null, pending = 2;
      const finish = () => {
        if (--pending !== 0 || settled) return;
        const existingIds = new Set((purchaseRows || []).map(row => String(row.id)));
        for (const record of records) {
          if (existingIds.has(String(record.id))) {
            fail(new Error("A purchase allocation with this ID already exists. No rows were saved."));
            return;
          }
          const linked = (allocationRows || []).filter(row => row.purchaseId === record.id);
          if (linked.length) {
            fail(new Error("An allocation already exists for this purchase. No rows were saved."));
            return;
          }
        }
        const now = new Date().toISOString();
        records.forEach(record => {
          const saved = { ...record, createdAt: record.createdAt || now, updatedAt: now };
          purchases.add(saved);
          movements.add({
            id: "purchase-" + saved.id,
            movementType: "purchase",
            materialId: saved.materialId,
            materialName: saved.materialName || "",
            quantityMetres: Number(saved.totalMaterialMetres || 0),
            sourceId: saved.id,
            sourceType: "purchase",
            movementDate: saved.purchaseDate || now.slice(0, 10),
            notes: "Purchase from " + (saved.supplierName || "supplier"),
            createdAt: now,
            updatedAt: now
          });
          logs.add({
            id: "activity-" + Date.now() + "-" + Math.random().toString(36).slice(2, 9),
            action: "created",
            section: "purchases",
            recordId: String(saved.id),
            recordLabel: String(saved.materialName || saved.id),
            timestamp: now,
            notes: "Saved as part of a single multi-row purchase."
          });
        });
      };
      purchaseRequest.onsuccess = () => { purchaseRows = purchaseRequest.result || []; finish(); };
      allocationRequest.onsuccess = () => { allocationRows = allocationRequest.result || []; finish(); };
      purchaseRequest.onerror = () => fail(purchaseRequest.error || new Error("Could not check existing purchases."));
      allocationRequest.onerror = () => fail(allocationRequest.error || new Error("Could not check existing purchase allocations."));
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(records);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error));
      };
      transaction.onerror = () => {
        if (!settled) { settled = true; reject(transaction.error || new Error("The complete purchase could not be saved. No partial purchase was kept.")); }
      };
      transaction.onabort = () => {
        if (!settled) { settled = true; reject(transaction.error || new Error("The complete purchase was cancelled. No partial purchase was kept.")); }
      };
    });
  }

  async function removePurchaseWithStock(purchaseId) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["purchases", "purchaseAllocations", "stockMovements", "attachments", "activityLog"], "readwrite");
      const purchases = tx.objectStore("purchases"), allocations = tx.objectStore("purchaseAllocations");
      const movements = tx.objectStore("stockMovements"), attachments = tx.objectStore("attachments"), logs = tx.objectStore("activityLog");
      let result = null, failure = null;
      const fail = error => { failure = error instanceof Error ? error : new Error(String(error)); try { tx.abort(); } catch (_) {} };
      const request = purchases.get(purchaseId);
      request.onsuccess = () => {
        const previous = request.result;
        if (!previous) { fail(new Error("Purchase not found.")); return; }
        if (previous.unusedBalanceRemoved) { fail(new Error("The unused balance of this purchase has already been removed. Its consumed history is retained.")); return; }
        const allocationRequest = allocations.getAll();
        allocationRequest.onsuccess = () => {
          const linked = (allocationRequest.result || []).filter(item => String(item.purchaseId) === String(purchaseId));
          const usedPieces = linked.reduce((sum,item) => sum + Math.max(0, Number(item.consumedQuantity) || 0), 0);
          const usedMetres = linked.reduce((sum,item) => sum + Math.max(0, Number(item.consumedMetres) || 0), 0);
          const rate = Number(previous.ratePerMetre ?? previous.unitRate ?? 0);
          const stamp = new Date().toISOString();
          if (usedPieces <= 0.0001 && usedMetres <= 0.0001) {
            const attachmentRequest = attachments.getAll();
            attachmentRequest.onsuccess = () => {
              const linkedAttachments = (attachmentRequest.result || []).filter(item => String(item.purchaseId || "") === String(purchaseId));
              linkedAttachments.forEach(item => attachments.delete(item.id));
              linked.forEach(item => allocations.delete(item.id));
              purchases.delete(purchaseId);
              movements.delete("purchase-" + purchaseId);
              logs.add({ id: "activity-" + Date.now() + "-" + Math.random().toString(36).slice(2,9), action: "deleted", section: "purchases", recordId: String(purchaseId), recordLabel: String(previous.materialName || purchaseId), timestamp: stamp, notes: "Purchase and " + linkedAttachments.length + " attached document(s) deleted together because none of its allocated material had been consumed. Unused quantity was removed from stock." });
              result = { deleted: true, retained: false, purchaseId, deletedAttachments: linkedAttachments.length };
            };
            attachmentRequest.onerror = () => fail(attachmentRequest.error || new Error("Could not remove the purchase's attached documents. The purchase was left unchanged."));
            return;
          }
          const retainedPieces = Math.ceil(usedPieces - 0.000001);
          const originalMetres = Number(previous.totalMaterialMetres ?? (Number(previous.quantity || 0) * Number(previous.cutPerPiece || 0)));
          const legacyCut = Number(previous.cutPerPiece || 0);
          const effectiveConsumedMetres = usedMetres > 0.0001 ? usedMetres : Number((usedPieces * legacyCut).toFixed(3));
          const consumedMetres = Number(effectiveConsumedMetres.toFixed(3));
          if (usedPieces > 0.0001 && usedMetres <= 0.0001 && legacyCut <= 0.0001 && originalMetres > 0.0001) {
            fail(new Error("This older purchase has consumed PCS but no recorded consumed metres or usable CUT. Its unused balance cannot be calculated safely, so the purchase was left unchanged."));
            return;
          }
          if (retainedPieces > Number(previous.quantity || 0) + 0.0001 || consumedMetres > originalMetres + 0.001) {
            fail(new Error("Consumed allocation history exceeds this purchase record. The purchase was not changed."));
            return;
          }
          const removedPieces = Math.max(0, Number(previous.quantity || 0) - retainedPieces);
          const removedMetres = Number(Math.max(0, originalMetres - consumedMetres).toFixed(3));
          linked.forEach(item => {
            const consumed = Math.max(0, Number(item.consumedQuantity) || 0);
            const metres = Number((Number(item.consumedMetres) || 0).toFixed(3));
            if (consumed <= 0.0001 && metres <= 0.0001) allocations.delete(item.id);
            else allocations.put({ ...item, allocatedQuantity: Math.ceil(consumed - 0.000001), allocatedMetres: metres, allocatedAmount: Number((metres * rate).toFixed(2)), updatedAt: stamp });
          });
          const retained = { ...previous, partiallyRetained: true, retainedBecauseConsumed: true, unusedBalanceRemoved: true, unusedRemovedQuantity: removedPieces, unusedRemovedMetres: removedMetres, unusedRemovedAt: stamp, updatedAt: stamp };
          purchases.put(retained);
          if (removedMetres > 0.0001) {
            const movementRequest = movements.get("purchase-" + purchaseId);
            movementRequest.onsuccess = () => {
              if (!movementRequest.result) {
                movements.add({
                  id: "purchase-" + purchaseId,
                  movementType: "purchase",
                  materialId: previous.materialId,
                  materialName: previous.materialName || "",
                  quantityMetres: originalMetres,
                  sourceId: purchaseId,
                  sourceType: "purchase",
                  movementDate: previous.purchaseDate || stamp.slice(0,10),
                  notes: "Purchase retained as historical stock entry because part of it was consumed.",
                  createdAt: previous.createdAt || stamp,
                  updatedAt: stamp
                });
              }
              movements.add({
                id: "purchase-unused-removal-" + purchaseId,
                movementType: "adjustment",
                materialId: previous.materialId,
                materialName: previous.materialName || "",
                quantityMetres: -removedMetres,
                sourceId: purchaseId,
                sourceType: "purchase_unused_removal",
                movementDate: previous.purchaseDate || stamp.slice(0,10),
                reason: "Unused purchase balance removed; consumed quantity retained.",
                createdAt: stamp,
                updatedAt: stamp
              });
            };
            movementRequest.onerror = () => fail(movementRequest.error || new Error("Could not preserve the original purchase stock history."));
          }
          logs.add({ id: "activity-" + Date.now() + "-" + Math.random().toString(36).slice(2,9), action: "updated", section: "purchases", recordId: String(purchaseId), recordLabel: String(previous.materialName || purchaseId), timestamp: stamp, notes: "Unused purchase balance removed from available stock. " + retainedPieces + " PCS / " + consumedMetres + " metres retained because that quantity has already been consumed; original purchase and costing history remain preserved." });
          result = { deleted: false, retained: true, purchase: retained };
        };
        allocationRequest.onerror = () => fail(allocationRequest.error || new Error("Could not check purchase allocations."));
      };
      request.onerror = () => fail(request.error || new Error("Could not find the purchase."));
      tx.oncomplete = () => { resolve(result); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error)); };
      tx.onerror = () => reject(failure || tx.error || new Error("Purchase and stock could not be updated safely."));
      tx.onabort = () => reject(failure || tx.error || new Error("Purchase removal was cancelled. No partial changes were saved."));
    });
  }

  async function cancelJobCardSafely(jobCardId, reason) {
    if (jobCardId === undefined || jobCardId === null || String(jobCardId).trim() === "") throw new Error("A valid Job Card is required.");
    const why = String(reason || "").trim();
    if (!why) throw new Error("Enter a cancellation reason.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["jobCards", "workOrders", "finishedStockMovements", "activityLog"], "readwrite");
      const jobs = transaction.objectStore("jobCards");
      const works = transaction.objectStore("workOrders");
      const finishedMovements = transaction.objectStore("finishedStockMovements");
      const logs = transaction.objectStore("activityLog");
      const jobRequest = jobs.get(jobCardId);
      const worksRequest = works.getAll();
      const finishedRowsRequest = finishedMovements.getAll();
      let job = null;
      let workRows = null;
      let finishedRows = null;
      let pending = 3;
      let failure = null;
      const fail = error => {
        if (failure) return;
        failure = error instanceof Error ? error : new Error(String(error));
        try { transaction.abort(); } catch (_) { reject(failure); }
      };
      const finish = () => {
        if (--pending !== 0 || failure) return;
        if (!job) { fail(new Error("This Job Card could not be found. Refresh and try again.")); return; }
        const wasCompleted = job.status === "completed";
        if (job.status === "cancelled") { fail(new Error("This Job Card is already cancelled.")); return; }
        if (wasCompleted && job.completion) {
          const hasJobLedger = (finishedRows || []).some(item => String(item.jobCardId) === String(job.id));
          const reversalQuantity = Math.max(0, Number(job.completion.acceptedPieces) || 0);
          const currentDesignBalance = (finishedRows || []).filter(item => String(item.designName || "Unnamed design") === String(job.designName || "Unnamed design")).reduce((sum, item) => sum + Number(item.quantityPieces || 0), 0);
          const availableBeforeReversal = currentDesignBalance + (hasJobLedger ? 0 : reversalQuantity);
          if (availableBeforeReversal - reversalQuantity < 0) {
            fail(new Error("This Job Card cannot be cancelled because finished stock for " + (job.designName || "this design") + " has only " + Math.max(0, availableBeforeReversal) + " PCS available, but cancellation would reverse " + reversalQuantity + " PCS. Correct the finished stock balance first. No changes were saved."));
            return;
          }
        }
        const linked = workRows.filter(work => work && String(work.jobCardId) === String(jobCardId));
        const withReceipts = wasCompleted ? [] : linked.filter(work => Array.isArray(work.receipts) && work.receipts.length > 0);
        if (withReceipts.length) {
          const numbers = withReceipts.map(work => work.challanNumber || work.id).join(", ");
          fail(new Error("This Job Card has receipt history on challan(s): " + numbers + ". These records need a controlled correction; Job Card cancellation is blocked to protect the receipt history."));
          return;
        }
        const active = linked.filter(work => { if (work.cancelled) return false; if (!wasCompleted) return true; const returned = (work.receipts || []).reduce((sum, receipt) => sum + Number(receipt.receivedPieces || 0), 0); return returned + 0.0001 < Number(work.sentPieces || 0); });
        if (active.length) {
          const numbers = active.map(work => work.challanNumber || work.id).join(", ");
          fail(new Error("Cancel the outstanding dispatch(es) first using each challan's “Cancel dispatch and reverse stock” action: " + numbers + ". This restores material consumption and stock before the Job Card can be cancelled."));
          return;
        }
        const stamp = new Date().toISOString();
        const updated = { ...job, status: "cancelled", cancelReason: why, cancelledAt: stamp, updatedAt: stamp };
        jobs.put(updated);
        if (wasCompleted && job.completion) {
          const hasJobLedger = (finishedRows || []).some(item => String(item.jobCardId) === String(job.id));
          if (!hasJobLedger) {
            finishedMovements.add({ id: "legacy-fg-" + job.id, movementType: "addition", quantityPieces: Math.max(0, Number(job.completion.acceptedPieces) || 0), jobCardId: job.id, jobCardNumber: job.jobCardNumber || "", designName: job.designName || "", movementDate: job.completion.completedAt || job.jobDate || stamp.slice(0,10), sourceType: "legacy_completion", sourceId: job.id, reason: "Existing completed Job Card carried forward before cancellation.", createdAt: stamp });
          }
          const movementId = "fg-cancel-" + job.id + "-" + stamp;
          finishedMovements.add({ id: movementId, movementType: "deduction", quantityPieces: -Math.abs(Number(job.completion.acceptedPieces) || 0), jobCardId: job.id, jobCardNumber: job.jobCardNumber || "", designName: job.designName || "", movementDate: stamp.slice(0,10), sourceType: "job_cancellation", sourceId: job.id, reason: "Finished stock reversed because the completed Job Card was cancelled.", createdAt: stamp });
          logs.add({ id: "activity-" + Date.now() + "-fg-cancel-" + Math.random().toString(36).slice(2,9), action: "created", section: "finishedStockMovements", recordId: movementId, recordLabel: String(job.designName || job.jobCardNumber || job.id), timestamp: stamp, notes: "Removed " + (Number(job.completion.acceptedPieces)||0) + " PCS from finished stock because the completed Job Card was cancelled." });
        }
        logs.add({
          id: "activity-" + Date.now() + "-job-cancel-" + Math.random().toString(36).slice(2, 9),
          action: "cancelled",
          section: "jobCards",
          recordId: String(job.id),
          recordLabel: String(job.jobCardNumber || job.id),
          timestamp: stamp,
          notes: why + (wasCompleted ? " · Completed Job Card cancelled and its finished stock quantity reversed." : " · Job Card cancellation safeguard passed: no active dispatches or receipt history.")
        });
      };
      jobRequest.onsuccess = () => { job = jobRequest.result || null; finish(); };
      worksRequest.onsuccess = () => { workRows = worksRequest.result || []; finish(); };
      finishedRowsRequest.onsuccess = () => { finishedRows = finishedRowsRequest.result || []; finish(); };
      jobRequest.onerror = () => fail(jobRequest.error || new Error("Could not load the Job Card."));
      worksRequest.onerror = () => fail(worksRequest.error || new Error("Could not verify the linked dispatch history."));
      finishedRowsRequest.onerror = () => fail(finishedRowsRequest.error || new Error("Could not load finished stock history."));
      transaction.oncomplete = () => {
        resolve(true);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error));
      };
      transaction.onerror = () => reject(failure || transaction.error || new Error("Job Card cancellation could not be saved safely."));
      transaction.onabort = () => reject(failure || transaction.error || new Error("Job Card cancellation was stopped. No partial changes were saved."));
    });
  }

  async function removeUnusedJobCard(jobCardId) {
    if (jobCardId === undefined || jobCardId === null || String(jobCardId).trim() === "") throw new Error("A valid Job Card is required.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const linkedStores = ["workOrders", "purchases", "costing", "approvals", "purchaseAllocations", "stockMovements", "finishedStockMovements", "production"];
      const transaction = db.transaction(["jobCards", ...linkedStores, "activityLog"], "readwrite");
      const jobs = transaction.objectStore("jobCards");
      const logs = transaction.objectStore("activityLog");
      let failure = null;
      let completed = false;
      const fail = error => {
        if (failure) return;
        failure = error instanceof Error ? error : new Error(String(error));
        try { transaction.abort(); } catch (_) { reject(failure); }
      };
      const jobRequest = jobs.get(jobCardId);
      jobRequest.onerror = () => fail(jobRequest.error || new Error("Could not find the Job Card."));
      jobRequest.onsuccess = () => {
        const job = jobRequest.result;
        if (!job) { fail(new Error("This Job Card could not be found. Refresh the page and try again.")); return; }
        if (job.status === "completed") {
          fail(new Error("A completed Job Card cannot be deleted because it may have added accepted pieces to finished stock. Keep it in history or use the correction/reopen process."));
          return;
        }
        let pending = linkedStores.length;
        const checkDone = () => {
          if (--pending !== 0 || failure) return;
          jobs.delete(jobCardId);
          logs.add({
            id: "activity-" + Date.now() + "-" + Math.random().toString(36).slice(2, 9),
            action: "deleted",
            section: "jobCards",
            recordId: String(jobCardId),
            recordLabel: String(job.jobCardNumber || jobCardId),
            timestamp: new Date().toISOString(),
            notes: "Unused Job Card permanently deleted; no linked production, purchase, costing or stock records were found."
          });
        };
        linkedStores.forEach(storeName => {
          const request = transaction.objectStore(storeName).getAll();
          request.onerror = () => fail(request.error || new Error("Could not verify linked " + storeName + " records."));
          request.onsuccess = () => {
            if (failure) return;
            const linked = (request.result || []).filter(record => record && String(record.jobCardId) === String(jobCardId));
            if (linked.length) {
              fail(new Error("This Job Card cannot be deleted because it has linked " + storeName + " records. Cancel it instead so its production history is preserved."));
              return;
            }
            checkDone();
          };
        });
      };
      transaction.oncomplete = () => { completed = true; resolve(true); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error)); };
      transaction.onerror = () => { if (!failure) reject(transaction.error || new Error("The Job Card could not be deleted safely.")); };
      transaction.onabort = () => { if (!completed) reject(failure || transaction.error || new Error("Job Card deletion was cancelled.")); };
    });
  }

  async function updateJobCardWithLinkedNumber(jobCard) {
    if (!jobCard || !jobCard.id || !String(jobCard.jobCardNumber || "").trim()) {
      throw new Error("A Job Card and its number are required.");
    }
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["jobCards", "purchases", "workOrders", "costing", "purchaseAllocations", "stockMovements", "finishedStockMovements", "activityLog"], "readwrite");
      const jobs = transaction.objectStore("jobCards");
      const purchases = transaction.objectStore("purchases");
      const workOrders = transaction.objectStore("workOrders");
      const costings = transaction.objectStore("costing");
      const allocations = transaction.objectStore("purchaseAllocations");
      const movements = transaction.objectStore("stockMovements");
      const finishedMovements = transaction.objectStore("finishedStockMovements");
      const logs = transaction.objectStore("activityLog");
      const jobRequest = jobs.getAll();
      const purchaseRequest = purchases.getAll();
      const workRequest = workOrders.getAll();
      const costingRequest = costings.getAll();
      const allocationRequest = allocations.getAll();
      const movementRequest = movements.getAll();
      const finishedMovementRequest = finishedMovements.getAll();
      let pending = 7;
      let jobRows, purchaseRows, workRows, costingRows, allocationRows, movementRows, finishedMovementRows;
      const fail = error => {
        try { transaction.abort(); } catch (_) {}
        reject(error || new Error("The Job Card correction could not be saved."));
      };
      const finish = () => {
        pending -= 1;
        if (pending !== 0) return;
        const current = jobRows.find(item => item.id === jobCard.id);
        if (!current) { fail(new Error("Job Card not found.")); return; }
        const number = String(jobCard.jobCardNumber).trim().toLowerCase();
        if (jobRows.some(item => item.id !== jobCard.id && String(item.jobCardNumber || "").trim().toLowerCase() === number)) {
          fail(new Error("That Job Card number is already in use."));
          return;
        }
        jobs.put(jobCard);
        const linked = [
          ...purchaseRows.filter(item => item.jobCardId === jobCard.id).map(item => ({ store: purchases, record: item, section: "purchases" })),
          ...workRows.filter(item => item.jobCardId === jobCard.id).map(item => ({ store: workOrders, record: item, section: "workOrders" })),
          ...costingRows.filter(item => item.jobCardId === jobCard.id).map(item => ({ store: costings, record: item, section: "costing" })),
          ...allocationRows.filter(item => item.jobCardId === jobCard.id).map(item => ({ store: allocations, record: item, section: "purchaseAllocations" })),
          ...movementRows.filter(item => item.jobCardId === jobCard.id).map(item => ({ store: movements, record: item, section: "stockMovements" })),
          ...finishedMovementRows.filter(item => item.jobCardId === jobCard.id).map(item => ({ store: finishedMovements, record: item, section: "finishedStockMovements" }))
        ];
        linked.forEach(item => {
          if (String(item.record.jobCardNumber || "") === String(jobCard.jobCardNumber || "")) return;
          item.store.put({ ...item.record, jobCardNumber: jobCard.jobCardNumber, updatedAt: jobCard.updatedAt || new Date().toISOString() });
          logs.add({
            id: "activity-" + Date.now() + "-" + Math.random().toString(36).slice(2, 9),
            action: "updated",
            section: item.section,
            recordId: String(item.record.id),
            recordLabel: String(jobCard.jobCardNumber),
            timestamp: new Date().toISOString(),
            notes: "Linked Job Card number updated to match the corrected Job Card."
          });
        });
        logs.add({
          id: "activity-" + Date.now() + "-job-number-" + Math.random().toString(36).slice(2, 9),
          action: "updated",
          section: "jobCards",
          recordId: String(jobCard.id),
          recordLabel: String(jobCard.jobCardNumber),
          timestamp: new Date().toISOString(),
          notes: auditChangeNotes(current,jobCard,"Job Card details corrected; linked purchases, dispatches, costing, purchase allocations, material stock and finished stock movement references were synchronized.")
        });
      };
      [[jobRequest, value => { jobRows = value || []; }], [purchaseRequest, value => { purchaseRows = value || []; }], [workRequest, value => { workRows = value || []; }], [costingRequest, value => { costingRows = value || []; }], [allocationRequest, value => { allocationRows = value || []; }], [movementRequest, value => { movementRows = value || []; }], [finishedMovementRequest, value => { finishedMovementRows = value || []; }]].forEach(([request, assign]) => {
        request.onsuccess = () => { assign(request.result); finish(); };
        request.onerror = () => fail(request.error);
      });
      transaction.oncomplete = () => {
        resolve(jobCard);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error));
      };
      transaction.onerror = () => reject(transaction.error || new Error("The Job Card correction could not be saved."));
      transaction.onabort = () => reject(transaction.error || new Error("The Job Card correction was cancelled."));
    });
  }


  async function addWorkOrdersWithStock(records, movements) {
    if (!Array.isArray(records) || !records.length) throw new Error("Add at least one component row to the challan.");
    if (!Array.isArray(movements) || movements.length !== records.length) throw new Error("Each component row must have a matching stock movement entry (or null).");
    const ids = new Set();
    records.forEach(record => {
      if (!record || !record.id || ids.has(String(record.id))) throw new Error("Every component dispatch must have a unique ID.");
      ids.add(String(record.id));
      if (!Number.isSafeInteger(Number(record.sentPieces)) || Number(record.sentPieces) < 1) throw new Error("Every component row must have a valid whole-piece quantity.");
    });
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const names = ["workOrders", "stockMovements", "activityLog", "purchaseAllocations", "purchases", "materials", "jobCards", "vendors"];
      const tx = db.transaction(names, "readwrite");
      const works = tx.objectStore("workOrders"), stock = tx.objectStore("stockMovements");
      const logs = tx.objectStore("activityLog"), allocationStore = tx.objectStore("purchaseAllocations");
      let failure = null, settled = false;
      const fail = error => {
        if (failure) return;
        failure = error instanceof Error ? error : new Error(String(error));
        try { tx.abort(); } catch (_) {}
      };
      const requests = {
        existingWorks: works.getAll(),
        existingLogs: logs.getAll(),
        allocations: allocationStore.getAll(),
        stockMovements: stock.getAll(),
        purchases: tx.objectStore("purchases").getAll(),
        materials: tx.objectStore("materials").getAll(),
        jobs: tx.objectStore("jobCards").getAll(),
        vendors: tx.objectStore("vendors").getAll()
      };
      const values = {};
      let pending = Object.keys(requests).length;
      const finish = () => {
        if (--pending !== 0 || failure) return;
        try {
          const existingIds = new Set((values.existingWorks || []).map(item => String(item.id)));
          if (records.some(record => existingIds.has(String(record.id)))) throw new Error("One of the component dispatch records already exists.");
          const first = records[0];
          const registeredVendor = (values.vendors || []).find(item => String(item.id) === String(first.vendorId));
          if (!registeredVendor || registeredVendor.active === false) throw new Error("Choose an active vendor from the Vendor Register before creating this challan.");
          if (records.some(record => String(record.challanId) !== String(first.challanId) || String(record.erpReference) !== String(first.erpReference) || String(record.challanNumber).trim().toLowerCase() !== String(first.challanNumber).trim().toLowerCase() || String(record.vendorId) !== String(first.vendorId) || String(record.dispatchDate) !== String(first.dispatchDate) || String(record.process).trim().toLowerCase() !== String(first.process).trim().toLowerCase() || Number(record.financialYearStart) !== Number(first.financialYearStart))) {
            throw new Error("Every component row in one physical challan must share the same reference, challan number, vendor, date and work stage.");
          }
          const previousRef = (values.existingLogs || []).some(item => String(item.section) === "challans" && String(item.recordLabel) === String(first.erpReference));
          if (previousRef || (values.existingWorks || []).some(item => String(item.erpReference || "") === String(first.erpReference))) throw new Error("This internal ERP reference has already been used. Generate a new challan reference.");
          const sameNumber = (values.existingWorks || []).some(item => {
            if (item.cancelled || item.isRework || String(item.challanNumber || "").trim().toLowerCase() !== String(first.challanNumber || "").trim().toLowerCase() || String(item.process || "").trim().toLowerCase() !== String(first.process || "").trim().toLowerCase() || String(item.vendorId || "") !== String(first.vendorId || "")) return false;
            const date = new Date(String(item.dispatchDate || "").slice(0,10) + "T00:00:00");
            const itemFy = Number.isInteger(Number(item.financialYearStart)) ? Number(item.financialYearStart) : Number.isFinite(date.getTime()) ? (date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1) : -1;
            return itemFy === Number(first.financialYearStart);
          });
          if (sameNumber) throw new Error("This vendor has already used this physical challan number for this work stage in the same financial year.");
          if (!first.challanId || !first.erpReference || !String(first.challanNumber || "").trim() || !String(first.vendorId || "").trim() || !String(first.process || "").trim() || !String(first.dispatchDate || "").trim()) throw new Error("The physical challan is missing its internal reference, physical number, vendor, date or work stage.");
          const challanDateText=String(first.dispatchDate||"");
          const challanDate=new Date(challanDateText+"T00:00:00");
          if(challanDateText.length!==10||challanDateText[4]!=="-"||challanDateText[7]!=="-"||!challanDateText.slice(0,4).split("").every(ch=>ch>="0"&&ch<="9")||!challanDateText.slice(5,7).split("").every(ch=>ch>="0"&&ch<="9")||!challanDateText.slice(8,10).split("").every(ch=>ch>="0"&&ch<="9")||Number.isNaN(challanDate.getTime())||challanDate.getFullYear()<1000||challanDate.getFullYear()!==Number(challanDateText.slice(0,4))||challanDate.getMonth()+1!==Number(challanDateText.slice(5,7))||challanDate.getDate()!==Number(challanDateText.slice(8,10)))throw new Error("The challan date is invalid.");
          const expectedFinancialYear=challanDate.getMonth()>=3?challanDate.getFullYear():challanDate.getFullYear()-1;
          if(!Number.isInteger(Number(first.financialYearStart))||Number(first.financialYearStart)!==expectedFinancialYear)throw new Error("The challan financial year must match its dispatch date (1 April to 31 March).");
          const jobs = values.jobs || [];
          const rowsByJob = new Map();
          records.forEach(record => {
            const job = jobs.find(item => String(item.id) === String(record.jobCardId));
            if (!job || !Array.isArray(job.components) || !job.components.length) throw new Error("A selected Job Card has no valid component recipe.");
            if (!rowsByJob.has(String(record.jobCardId))) rowsByJob.set(String(record.jobCardId), []);
            rowsByJob.get(String(record.jobCardId)).push(record);
          });
          rowsByJob.forEach((rows, jobId) => {
            const job = jobs.find(item => String(item.id) === jobId);
            const indices = rows.map(item => Number(item.componentIndex));
            if (rows.length !== job.components.length || new Set(indices).size !== job.components.length || job.components.some((component,index) => !indices.includes(index))) throw new Error("Every component of " + (job.jobCardNumber || "the selected Job Card") + " must be included exactly once in this challan.");
            if (new Set(rows.map(item => Number(item.sentPieces))).size !== 1) throw new Error("All components of one design must be dispatched in the same PCS quantity.");
          });
          const allWorks = [...(values.existingWorks || [])];
          const allAllocations = [...(values.allocations || [])];
          const allMovements = [...(values.stockMovements || [])];
          const materials = values.materials || [], purchases = values.purchases || [];
          const pendingMaterialUse = new Map();
          const stamp = new Date().toISOString();

          records.forEach((record, index) => {
            const job = jobs.find(item => String(item.id) === String(record.jobCardId));
            if (!job) throw new Error("The linked Job Card for " + (record.jobCardNumber || "a component row") + " could not be found.");
            if (job.status === "completed" || job.status === "cancelled") throw new Error("A completed or cancelled Job Card cannot receive a new production dispatch.");
            const requestedPieces = Number(record.sentPieces);
            const process = String(record.process || "").trim().toLowerCase();
            const designStageWorks = allWorks.filter(item => item && !item.cancelled && !item.isRework && String(item.jobCardId) === String(record.jobCardId) && String(item.process || "").trim().toLowerCase() === process);
            if (designStageWorks.some(item => String(item.vendorId) !== String(record.vendorId))) throw new Error("All components of this design must stay with the same vendor for the selected work stage.");
            const componentWorks = allWorks.filter(item => item && !item.cancelled && !item.isRework && String(item.jobCardId) === String(record.jobCardId) && Number(item.componentIndex) === Number(record.componentIndex));
            const orderedWorks = [...componentWorks].sort((a,b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
            const processGroups = [];
            orderedWorks.forEach(item => {
              const key = String(item.process || "").trim().toLowerCase();
              if (!processGroups.length || processGroups[processGroups.length - 1].key !== key) processGroups.push({key,works:[]});
              processGroups[processGroups.length - 1].works.push(item);
            });
            const sentForCurrent = componentWorks.filter(item => String(item.process || "").trim().toLowerCase() === process).reduce((sum,item) => sum + Number(item.sentPieces || 0),0);
            const acceptedInProcess = key => componentWorks.filter(item => String(item.process || "").trim().toLowerCase() === key).reduce((sum,item) => sum + (item.receipts || []).reduce((total,receipt) => {
              if (receipt.qualityStatus === "Approved") return total + Number(receipt.acceptedPieces || 0);
              if (receipt.qualityStatus === "Needs rework") return total + Number(receipt.acceptedPieces || 0) + Number(receipt.reworkAcceptedPieces || 0);
              return total;
            },0),0);
            let stageAvailable;
            if (!processGroups.length || (processGroups.length === 1 && processGroups[0].key === process)) {
              stageAvailable = Math.max(0,Number(job.plannedPieces || 0) - sentForCurrent);
            } else if (processGroups[processGroups.length - 1].key === process) {
              stageAvailable = Math.max(0,acceptedInProcess(processGroups[processGroups.length - 2].key) - sentForCurrent);
            } else {
              if (processGroups.some(group => group.key === process)) throw new Error("This component has already moved beyond the selected process. Use the linked rework action for earlier-stage corrections.");
              stageAvailable = Math.max(0,acceptedInProcess(processGroups[processGroups.length - 1].key) - sentForCurrent);
            }
            if (requestedPieces > stageAvailable) throw new Error("Dispatch for " + (record.jobCardNumber || "a Job Card") + " · " + (record.componentName || "component") + " exceeds the available quantity. Available: " + stageAvailable + " PCS.");

            const movement = movements[index];
            const consumes = Boolean(movement && movement.movementType === "consumption");
            if (movement && String(movement.sourceId) !== String(record.id)) throw new Error("A stock movement is linked to the wrong component row.");
            if (consumes) {
              const cut = Number(record.cut);
              if (!Number.isFinite(cut) || cut < 0) throw new Error("The initial material dispatch must have a valid component CUT.");
              const material = materials.find(item => String(item.id) === String(movement.materialId));
              if (!material) throw new Error("The selected material could not be found in the stock register.");
              const materialMoves = (values.stockMovements || []).filter(item => String(item.materialId) === String(movement.materialId));
              const recordedPurchaseIds = new Set(materialMoves.filter(item => item.sourceType === "purchase").map(item => String(item.sourceId)));
              const legacyPurchases = purchases.filter(item => String(item.materialId) === String(movement.materialId) && !recordedPurchaseIds.has(String(item.id)));
              const opening = Number(material.openingQuantity) || 0;
              const ledgerBalance = materialMoves.reduce((sum,item) => sum + Number(item.quantityMetres || 0),0);
              const legacyBalance = legacyPurchases.reduce((sum,item) => sum + Number(item.totalMaterialMetres ?? (Number(item.quantity || 0) * Number(item.cutPerPiece || 0))),0);
              const alreadyRequested = pendingMaterialUse.get(String(movement.materialId)) || 0;
              const required = Number((requestedPieces * cut).toFixed(3));
              const available = opening + ledgerBalance + legacyBalance - alreadyRequested;
              if (available + 0.0001 < required) throw new Error("Insufficient " + (material.materialName || "material") + " stock for this challan. Required: " + required + "; available after other rows: " + Math.max(0,available).toFixed(3) + ".");
              pendingMaterialUse.set(String(movement.materialId),alreadyRequested + required);

              const componentRows = allAllocations.filter(item => String(item.jobCardId) === String(record.jobCardId) && Number(item.componentIndex) === Number(record.componentIndex));
              if (componentRows.some(item => String(item.materialId) !== String(movement.materialId))) throw new Error("Every purchase allocated to this component must match the material being consumed.");
              let remainingPieces = requestedPieces;
              const allocationConsumption = [];
              componentRows.sort((a,b) => (a.purchaseDate || "").localeCompare(b.purchaseDate || "") || (a.createdAt || "").localeCompare(b.createdAt || ""));
              for (const row of componentRows) {
                if (remainingPieces <= 0) break;
                const availablePieces = Math.max(0,Number(row.allocatedQuantity || 0) - Number(row.consumedQuantity || 0));
                const takePieces = Math.min(availablePieces,remainingPieces);
                if (takePieces > 0) {
                  const takeMetres = Number((takePieces * cut).toFixed(3));
                  row.consumedMetres = Number((Number(row.consumedMetres || 0) + takeMetres).toFixed(3));
                  row.consumedQuantity = Number((Number(row.consumedQuantity || 0) + takePieces).toFixed(3));
                  row.updatedAt = stamp;
                  allocationConsumption.push({allocationId:row.id,consumedMetres:takeMetres,consumedQuantity:takePieces});
                  remainingPieces -= takePieces;
                }
              }
              if (remainingPieces > 0) throw new Error(componentRows.length ? "The challan exceeds the remaining allocated purchase PCS for " + (record.jobCardNumber || "this Job Card") + ". Allocate more purchased pieces first." : "Allocate a recorded purchase to " + (record.jobCardNumber || "this Job Card") + " before dispatching material.");
              if (allocationConsumption.length) record.allocationConsumption = allocationConsumption;
            }
            allWorks.push(record);
            if (movement) allMovements.push(movement);
          });

          allAllocations.forEach(item => {
            if (records.some(record => Array.isArray(record.allocationConsumption) && record.allocationConsumption.some(entry => entry.allocationId === item.id))) allocationStore.put(item);
          });
          logs.add({id:"activity-" + Date.now() + "-challan-" + Math.random().toString(36).slice(2,9),action:"created",section:"challans",recordId:String(first.challanId),recordLabel:String(first.erpReference),timestamp:stamp,notes:"Physical challan " + String(first.challanNumber) + " · " + String(first.process) + " · " + String(first.vendorName || "")});
          records.forEach((record,index) => {
            works.add(record);
            const movement = movements[index];
            if (movement) stock.add(movement);
            logs.add({id:"activity-" + Date.now() + "-" + Math.random().toString(36).slice(2,9),action:"created",section:"workOrders",recordId:String(record.id),recordLabel:String(record.jobCardNumber || record.challanNumber || record.id),timestamp:stamp});
            if (movement) logs.add({id:"activity-" + Date.now() + "-stock-" + Math.random().toString(36).slice(2,9),action:"created",section:"stockMovements",recordId:String(movement.id),recordLabel:String(movement.materialName || movement.id),timestamp:stamp});
          });
        } catch (error) { fail(error); }
      };
      Object.entries(requests).forEach(([key,request]) => {
        request.onsuccess = () => { values[key] = request.result; finish(); };
        request.onerror = () => fail(request.error || new Error("Could not verify every challan component, stock balance and purchase allocation."));
      });
      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(records);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:",error));
      };
      tx.onerror = () => { if (settled) return; settled = true; reject(failure || tx.error || new Error("The complete challan could not be saved.")); };
      tx.onabort = () => { if (settled) return; settled = true; reject(failure || tx.error || new Error("The complete challan was cancelled; no component rows were saved.")); };
    });
  }

  async function cancelWorkOrdersWithStock(workOrderIds, reason) {
    if (!Array.isArray(workOrderIds) || !workOrderIds.length || !String(reason || "").trim()) throw new Error("Select a challan and enter a cancellation reason.");
    const ids = [...new Set(workOrderIds.map(String))];
    if (ids.length !== workOrderIds.length) throw new Error("The challan contains duplicate component references.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["workOrders","stockMovements","purchaseAllocations","activityLog"],"readwrite");
      const works=tx.objectStore("workOrders"),movements=tx.objectStore("stockMovements"),allocations=tx.objectStore("purchaseAllocations"),logs=tx.objectStore("activityLog");
      let failure=null,settled=false;
      const fail=error=>{if(failure)return;failure=error instanceof Error?error:new Error(String(error));try{tx.abort();}catch(_){}};
      const requests={allWorks:works.getAll(),allMovements:movements.getAll(),allAllocations:allocations.getAll()};
      const values={};let pending=Object.keys(requests).length;
      const finish=()=>{
        if(--pending!==0||failure)return;
        try{
          const selected=ids.map(id=>(values.allWorks||[]).find(item=>String(item.id)===id));
          if(selected.some(item=>!item))throw new Error("One of the challan component records could not be found.");
          if(selected.some(item=>item.cancelled||item.isRework||(item.receipts||[]).length))throw new Error("A challan with a return, rework record or previous cancellation cannot be cancelled as a whole.");
          const challanId=String(selected[0].challanId||"");
          if(!challanId||selected.some(item=>String(item.challanId||"")!==challanId))throw new Error("Select component rows from one consolidated challan only.");
          const completeGroup=(values.allWorks||[]).filter(item=>!item.isRework&&String(item.challanId||"")===challanId);
          if(completeGroup.length!==selected.length||completeGroup.some(item=>!ids.includes(String(item.id))))throw new Error("Every component row in the physical challan must be selected. No partial challan cancellation was made.");
          if(selected.some(item=>String(item.erpReference||"")!==String(selected[0].erpReference||"")||String(item.challanNumber||"")!==String(selected[0].challanNumber||"")||String(item.vendorId||"")!==String(selected[0].vendorId||"")||String(item.process||"")!==String(selected[0].process||"")))throw new Error("The shared challan details are inconsistent. Review the records before cancelling.");
          const allocationTotals=new Map(),reversals=[],now=new Date().toISOString();
          selected.forEach(record=>{
            (record.allocationConsumption||[]).forEach(item=>{
              const current=allocationTotals.get(String(item.allocationId))||{metres:0,quantity:0};
              current.metres+=Number(item.consumedMetres||0);current.quantity+=Number(item.consumedQuantity||0);
              allocationTotals.set(String(item.allocationId),current);
            });
            const movementId="consumption-"+record.id;
            const original=(values.allMovements||[]).find(item=>String(item.id)===movementId);
            const componentHistory=(values.allWorks||[]).filter(item=>!item.cancelled&&!item.isRework&&String(item.jobCardId)===String(record.jobCardId)&&Number(item.componentIndex)===Number(record.componentIndex)).sort((a,b)=>(a.createdAt||"").localeCompare(b.createdAt||""));
            const isInitialProcess=componentHistory.length>0&&String(componentHistory[0].process||"").trim().toLowerCase()===String(record.process||"").trim().toLowerCase();
            if(!original&&isInitialProcess)throw new Error("The original material deduction for the initial dispatch of "+(record.jobCardNumber||record.id)+" · "+(record.componentName||"component")+" is missing. Nothing was cancelled.");
            if(original&&original.reversedAt)throw new Error("The original material deduction for "+(record.challanNumber||record.id)+" was already reversed. Review stock history before cancelling.");
            if(original)reversals.push({record,original});
          });
          for(const [allocationId,total] of allocationTotals){
            const allocation=(values.allAllocations||[]).find(item=>String(item.id)===allocationId);
            if(!allocation)throw new Error("A purchase allocation linked to this challan is missing. Nothing was cancelled.");
            if(Number(allocation.consumedQuantity||0)+0.0001<total.quantity||Number(allocation.consumedMetres||0)+0.0001<total.metres)throw new Error("The purchase allocation no longer matches this challan's recorded consumption. Nothing was cancelled.");
            allocation.consumedMetres=Math.max(0,Number((Number(allocation.consumedMetres||0)-total.metres).toFixed(3)));
            allocation.consumedQuantity=Math.max(0,Number((Number(allocation.consumedQuantity||0)-total.quantity).toFixed(3)));
            allocation.updatedAt=now;allocations.put(allocation);
          }
          reversals.forEach(({record,original})=>{
            movements.add({id:"reversal-consumption-"+record.id,movementType:"adjustment",materialId:original.materialId,materialName:original.materialName,quantityMetres:Math.abs(Number(original.quantityMetres||0)),sourceId:record.id,sourceType:"workOrderCancellation",movementDate:now.slice(0,10),notes:"Reversal of cancelled dispatch "+(record.challanNumber||record.id)+" · "+String(reason).trim(),createdAt:now,updatedAt:now});
            original.reversedAt=now;movements.put(original);
          });
          selected.forEach(record=>{
            record.cancelled=true;record.cancelReason=String(reason).trim();record.cancelledAt=now;record.updatedAt=now;works.put(record);
            logs.add({id:"activity-"+Date.now()+"-cancel-"+Math.random().toString(36).slice(2,9),action:"cancelled",section:"workOrders",recordId:String(record.id),recordLabel:String(record.erpReference||record.challanNumber||record.id),timestamp:now,notes:String(reason).trim()});
          });
          logs.add({id:"activity-"+Date.now()+"-challan-cancel-"+Math.random().toString(36).slice(2,9),action:"cancelled",section:"challans",recordId:String(selected[0].challanId||selected[0].id),recordLabel:String(selected[0].erpReference||selected[0].challanNumber||selected[0].id),timestamp:now,notes:String(reason).trim()});
        }catch(error){fail(error);}
      };
      Object.entries(requests).forEach(([key,request])=>{request.onsuccess=()=>{values[key]=request.result;finish();};request.onerror=()=>fail(request.error||new Error("Could not verify all challan stock and allocation records."));});
      tx.oncomplete=()=>{if(settled)return;settled=true;resolve(true);maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup failed:",error));};
      tx.onerror=()=>{if(settled)return;settled=true;reject(failure||tx.error||new Error("The challan could not be cancelled safely."));};
      tx.onabort=()=>{if(settled)return;settled=true;reject(failure||tx.error||new Error("Challan cancellation was cancelled; no rows were changed."));};
    });
  }

  async function addWorkOrderWithStock(record, movement, newAllocations) {
    if (!record || !record.id) throw new Error("A dispatch must have a unique ID.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const names = ["workOrders", "stockMovements", "activityLog", "purchaseAllocations", "purchases", "materials", "jobCards"];
      const tx = db.transaction(names, "readwrite");
      const works = tx.objectStore("workOrders"), movements = tx.objectStore("stockMovements");
      const logs = tx.objectStore("activityLog"), allocations = tx.objectStore("purchaseAllocations");
      const additions = Array.isArray(newAllocations) ? newAllocations : [];
      const isConsumption = Boolean(movement && movement.movementType === "consumption");
      const requestedPieces = Number(record.sentPieces);
      const componentCut = isConsumption ? Number(record.cut) : 0;
      let failure = null, settled = false;
      const fail = error => {
        if (failure) return;
        failure = error instanceof Error ? error : new Error(String(error));
        try { tx.abort(); } catch (_) {}
      };
      const requests = {
        existing: works.get(record.id),
        allWorks: works.getAll(),
        job: tx.objectStore("jobCards").get(record.jobCardId),
        allocations: allocations.getAll(),
        movements: movements.getAll(),
        purchases: tx.objectStore("purchases").getAll(),
        materials: tx.objectStore("materials").getAll()
      };
      const values = {};
      let pending = Object.keys(requests).length;
      const finish = () => {
        if (--pending !== 0 || failure) return;
        try {
          if (values.existing) throw new Error("This dispatch already exists.");
          if (!values.job) throw new Error("The linked Job Card could not be found.");
          if (values.job.status === "completed" || values.job.status === "cancelled") throw new Error("A completed or cancelled Job Card cannot receive a new production dispatch.");
          {
            const currentProcess = String(record.process || "").trim().toLowerCase();
            const componentWorks = (values.allWorks || []).filter(item => item && !item.cancelled && !item.isRework && String(item.jobCardId) === String(record.jobCardId) && Number(item.componentIndex) === Number(record.componentIndex));
            const orderedWorks = [...componentWorks].sort((a,b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
            const processGroups = [];
            orderedWorks.forEach(item => { const key = String(item.process || "").trim().toLowerCase(); if (!processGroups.length || processGroups[processGroups.length - 1].key !== key) processGroups.push({ key, works: [] }); processGroups[processGroups.length - 1].works.push(item); });
            const sentForCurrent = componentWorks.filter(item => String(item.process || "").trim().toLowerCase() === currentProcess).reduce((sum,item) => sum + Number(item.sentPieces || 0), 0);
            const acceptedInProcess = key => componentWorks.filter(item => String(item.process || "").trim().toLowerCase() === key).reduce((sum,item) => sum + (item.receipts || []).reduce((total,receipt) => {
              if (receipt.qualityStatus === "Approved") return total + Number(receipt.acceptedPieces || 0);
              if (receipt.qualityStatus === "Needs rework") return total + Number(receipt.acceptedPieces || 0) + Number(receipt.reworkAcceptedPieces || 0);
              return total;
            }, 0), 0);
            let stageAvailable;
            if (!processGroups.length || (processGroups.length === 1 && processGroups[0].key === currentProcess)) {
              stageAvailable = Math.max(0, Number(values.job.plannedPieces || 0) - sentForCurrent);
            } else if (processGroups[processGroups.length - 1].key === currentProcess) {
              const previous = processGroups[processGroups.length - 2];
              stageAvailable = Math.max(0, acceptedInProcess(previous.key) - sentForCurrent);
            } else {
              if (processGroups.some(group => group.key === currentProcess)) throw new Error("This component has already moved beyond the selected process. Use the linked rework action for earlier-stage corrections.");
              stageAvailable = Math.max(0, acceptedInProcess(processGroups[processGroups.length - 1].key) - sentForCurrent);
            }
            if (requestedPieces > stageAvailable) throw new Error("This dispatch exceeds the component quantity accepted at the previous stage. Available to send: " + stageAvailable + " PCS.");
          }
          if (!Number.isSafeInteger(requestedPieces) || requestedPieces < 1) {
            throw new Error("The dispatch must have a valid whole-piece quantity.");
          }
          if (isConsumption && (!Number.isFinite(componentCut) || componentCut < 0)) {
            throw new Error("The initial material dispatch must have a valid component CUT.");
          }
          if (isConsumption) {
            const material = values.materials.find(item => String(item.id) === String(movement.materialId));
            if (!material) throw new Error("The selected material could not be found in the stock register.");
            const materialMoves = values.movements.filter(item => String(item.materialId) === String(movement.materialId));
            const recordedPurchaseIds = new Set(materialMoves.filter(item => item.sourceType === "purchase").map(item => String(item.sourceId)));
            const legacyPurchases = values.purchases.filter(item => String(item.materialId) === String(movement.materialId) && !recordedPurchaseIds.has(String(item.id)));
            const opening = Number(material.openingQuantity) || 0;
            const ledgerBalance = materialMoves.reduce((sum, item) => sum + Number(item.quantityMetres || 0), 0);
            const legacyBalance = legacyPurchases.reduce((sum, item) => sum + Number(item.totalMaterialMetres ?? (Number(item.quantity || 0) * Number(item.cutPerPiece || 0))), 0);
            const available = opening + ledgerBalance + legacyBalance;
            const requiredMetres = Number((requestedPieces * componentCut).toFixed(3));
            if (available + 0.0001 < requiredMetres) {
              throw new Error("Insufficient available stock for this dispatch. Required: " + requiredMetres + " " + (material.unit || "units") + "; available: " + Math.max(0, available).toFixed(3) + ".");
            }
          }
          const allRows = values.allocations || [];
          const componentRows = allRows.filter(item => item.jobCardId === record.jobCardId && Number(item.componentIndex) === Number(record.componentIndex));
          if (isConsumption && [...componentRows, ...additions].some(item => String(item.materialId) !== String(movement.materialId))) {
            throw new Error("Every purchase allocated to this component must match the material being consumed.");
          }
          const purchaseTotals = new Map();
          for (const item of additions) {
            if (!item.id || !item.purchaseId || !Number.isSafeInteger(Number(item.allocatedQuantity)) || Number(item.allocatedQuantity) < 1) throw new Error("Each new allocation must have a purchase and positive whole-piece quantity.");
            purchaseTotals.set(item.purchaseId, (purchaseTotals.get(item.purchaseId) || 0) + Number(item.allocatedQuantity));
          }
          if (additions.some(item => item.jobCardId !== record.jobCardId || Number(item.componentIndex) !== Number(record.componentIndex))) {
            throw new Error("Purchase allocation must match this Job Card component.");
          }
          for (const [id, quantity] of purchaseTotals) {
            const purchase = values.purchases.find(item => item.id === id);
            const used = allRows.filter(item => item.purchaseId === id).reduce((sum, item) => sum + Number(item.allocatedQuantity || 0), 0);
            const selected = additions.filter(item => item.purchaseId === id);
            if (!purchase) throw new Error("A selected source purchase could not be found.");
            if (selected.some(item => String(item.materialId) !== String(purchase.materialId))) throw new Error("The allocated material does not match the material recorded on its source purchase.");
            if (used + quantity > Number(purchase.quantity || 0)) throw new Error("The allocation exceeds the available purchase quantity.");
          }
          let remainingPieces = requestedPieces;
          const allocationConsumption = [];
          additions.forEach(item => { allocations.add(item); componentRows.push(item); });
          componentRows.sort((a,b) => (a.purchaseDate || "").localeCompare(b.purchaseDate || "") || (a.createdAt || "").localeCompare(b.createdAt || ""));
          if (isConsumption) {
            for (const row of componentRows) {
              if (remainingPieces <= 0) break;
              const allocatedPieces = Number(row.allocatedQuantity || 0);
              const consumedPieces = Number(row.consumedQuantity || 0);
              const takePieces = Math.min(Math.max(0, allocatedPieces - consumedPieces), remainingPieces);
              if (takePieces > 0) {
                const takeMetres = Number((takePieces * componentCut).toFixed(3));
                allocations.put({ ...row, consumedMetres: Number((Number(row.consumedMetres || 0) + takeMetres).toFixed(3)), consumedQuantity: Number((consumedPieces + takePieces).toFixed(3)), updatedAt: new Date().toISOString() });
                allocationConsumption.push({ allocationId: row.id, consumedMetres: takeMetres, consumedQuantity: takePieces });
                remainingPieces -= takePieces;
              }
            }
            if (remainingPieces > 0) throw new Error(componentRows.length ? "This dispatch exceeds the remaining allocated purchase PCS. Allocate more purchased pieces before saving it." : "Allocate a recorded purchase before saving this material-consuming challan.");
          }
          if (allocationConsumption.length) record.allocationConsumption = allocationConsumption;
          works.add(record);
          if (movement) movements.add(movement);
          const stamp = new Date().toISOString();
          logs.add({ id: "activity-" + Date.now() + "-" + Math.random().toString(36).slice(2,9), action: "created", section: "workOrders", recordId: String(record.id), recordLabel: String(record.jobCardNumber || record.challanNumber || record.id), timestamp: stamp });
          if (movement) logs.add({ id: "activity-" + Date.now() + "-stock-" + Math.random().toString(36).slice(2,9), action: "created", section: "stockMovements", recordId: String(movement.id), recordLabel: String(movement.materialName || movement.id), timestamp: stamp });
        } catch (error) { fail(error); }
      };
      Object.entries(requests).forEach(([key, request]) => {
        request.onsuccess = () => { values[key] = request.result; finish(); };
        request.onerror = () => fail(request.error || new Error("Could not verify the stock and allocation records."));
      });
      tx.oncomplete = () => { if (settled) return; settled = true; resolve(record); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error)); };
      tx.onerror = () => { if (settled) return; settled = true; reject(failure || tx.error || new Error("Dispatch and material deduction could not be saved together.")); };
      tx.onabort = () => { if (settled) return; settled = true; reject(failure || tx.error || new Error("Dispatch and material deduction were cancelled.")); };
    });
  }

  async function createJobCardWithFirstDispatch(jobCard, workOrder, movement, allocations) {
    if (!jobCard?.id || !workOrder?.id || workOrder.jobCardId !== jobCard.id) throw new Error("Job Card and first challan details are required.");
    const rows = Array.isArray(allocations) ? allocations : [];
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const names = ["jobCards", "workOrders", "purchases", "purchaseAllocations", "stockMovements", "activityLog"];
      const tx = db.transaction(names, "readwrite");
      const jobs = tx.objectStore("jobCards"), works = tx.objectStore("workOrders");
      const purchases = tx.objectStore("purchases"), allocationStore = tx.objectStore("purchaseAllocations");
      const movements = tx.objectStore("stockMovements"), logs = tx.objectStore("activityLog");
      let pending = 3, purchaseRows = [], allocationRows = [], existingWorkRows = [];
      const fail = message => { try { tx.abort(); } catch (_) {} reject(new Error(message)); };
      const finish = () => {
        pending--; if (pending) return;
        const physicalNumber = String(workOrder.challanNumber || "").trim().toLowerCase();
        const stage = String(workOrder.process || "").trim().toLowerCase();
        const vendorId = String(workOrder.vendorId || "");
        const dispatchDate = String(workOrder.dispatchDate || "");
        const date = new Date(dispatchDate + "T00:00:00");
        const parts = dispatchDate.split("-").map(Number);
        if (!physicalNumber || !stage || !vendorId || dispatchDate.length !== 10 || dispatchDate[4] !== "-" || dispatchDate[7] !== "-" || !Number.isFinite(date.getTime()) || date.getFullYear() !== parts[0] || date.getMonth() + 1 !== parts[1] || date.getDate() !== parts[2]) { fail("The first challan needs a physical number, vendor, work stage and valid dispatch date."); return; }
        const financialYear = date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;
        if (workOrder.financialYearStart !== undefined && Number(workOrder.financialYearStart) !== financialYear) { fail("The first challan financial year must match its dispatch date."); return; }
        const duplicateNumber = existingWorkRows.some(item => {
          if (item.cancelled || item.isRework || String(item.challanNumber || "").trim().toLowerCase() !== physicalNumber || String(item.process || "").trim().toLowerCase() !== stage || String(item.vendorId || "") === vendorId) return false;
          const otherDate = new Date(String(item.dispatchDate || "").slice(0, 10) + "T00:00:00");
          const otherFy = Number.isInteger(Number(item.financialYearStart)) ? Number(item.financialYearStart) : Number.isFinite(otherDate.getTime()) ? (otherDate.getMonth() >= 3 ? otherDate.getFullYear() : otherDate.getFullYear() - 1) : -1;
          return otherFy === financialYear;
        });
        if (duplicateNumber) { fail("That physical challan number is already recorded for a different vendor at this work stage in the same financial year."); return; }
        const totals = new Map();
        for (const a of rows) {
          if (!a.id || !a.purchaseId || !Number.isSafeInteger(Number(a.allocatedQuantity)) || Number(a.allocatedQuantity) < 1) { fail("Each allocation needs a valid purchase and positive whole-piece quantity."); return; }
          if (a.jobCardId !== jobCard.id || Number(a.componentIndex) !== Number(workOrder.componentIndex)) { fail("Every purchase allocation must belong to the new Job Card component."); return; }
          if (movement && movement.movementType === "consumption" && String(a.materialId) !== String(movement.materialId)) { fail("Every selected purchase must match the material being consumed for this component."); return; }
          totals.set(a.purchaseId, (totals.get(a.purchaseId) || 0) + Number(a.allocatedQuantity));
        }
        for (const [purchaseId, quantity] of totals) {
          const p = purchaseRows.find(x => x.id === purchaseId);
          if (!p) { fail("A selected purchase could not be found. Refresh and try again."); return; }
          if (rows.some(a => a.purchaseId === purchaseId && String(a.materialId) !== String(p.materialId))) { fail("The allocated material does not match the material recorded on its source purchase."); return; }
          const already = allocationRows.filter(a => a.purchaseId === purchaseId).reduce((s,a) => s + Number(a.allocatedQuantity || 0), 0);
          if (already + quantity > Number(p.quantity || 0)) { fail("The allocation exceeds the available quantity for " + (p.materialName || "a purchase") + "."); return; }
        }
        const isConsumption=Boolean(movement&&movement.movementType==="consumption");
        const requestedPieces=isConsumption?Number(workOrder.sentPieces):0;
        const componentCut=isConsumption?Number(workOrder.cut):0;
        if(isConsumption&&(!Number.isSafeInteger(requestedPieces)||requestedPieces<1||!Number.isFinite(componentCut)||componentCut<0)){fail("The first challan must have a valid whole-piece quantity and component CUT.");return;}
        jobs.add(jobCard); works.add(workOrder);
        const ordered=[...rows].sort((x,y)=>(x.purchaseDate||"").localeCompare(y.purchaseDate||"")||(x.createdAt||"").localeCompare(y.createdAt||""));
        let remainingPieces=requestedPieces;const allocationConsumption=[];
        for(const a of ordered){
          const allocatedPieces=Number(a.allocatedQuantity||0);
          const alreadyConsumedPieces=Number(a.consumedQuantity||0);
          const availablePieces=Math.max(0,allocatedPieces-alreadyConsumedPieces);
          const takePieces=Math.min(availablePieces,remainingPieces);
          if(takePieces>0){
            const takeMetres=Number((takePieces*componentCut).toFixed(3));
            const consumedMetres=Number((Number(a.consumedMetres||0)+takeMetres).toFixed(3));
            const consumedQuantity=Number((alreadyConsumedPieces+takePieces).toFixed(3));
            allocationStore.add({...a,consumedMetres,consumedQuantity});
            allocationConsumption.push({allocationId:a.id,consumedMetres:takeMetres,consumedQuantity:takePieces});
            remainingPieces-=takePieces;
          }else allocationStore.add(a);
        }
        if(remainingPieces>0){fail("The first challan exceeds the remaining allocated purchase PCS. Allocate enough purchased pieces before saving it.");return;}
        if(allocationConsumption.length)workOrder.allocationConsumption=allocationConsumption;
        if (movement) movements.add(movement);
        const stamp = new Date().toISOString();
        logs.add({id:"activity-"+Date.now()+"-newjob",action:"created",section:"jobCards",recordId:String(jobCard.id),recordLabel:String(jobCard.jobCardNumber),timestamp:stamp,notes:"Job Card created with its first Job Challan and purchase allocations."});
        logs.add({id:"activity-"+Date.now()+"-firstchallan",action:"created",section:"workOrders",recordId:String(workOrder.id),recordLabel:String(workOrder.challanNumber),timestamp:stamp});
        rows.forEach(a=>logs.add({id:"activity-"+Date.now()+"-"+Math.random().toString(36).slice(2,8),action:"allocated",section:"purchaseAllocations",recordId:String(a.id),recordLabel:String(a.purchaseId),timestamp:stamp,notes:"Allocated "+a.allocatedQuantity+" purchase pieces to "+jobCard.jobCardNumber+"."}));
      };
      const pReq=purchases.getAll(),aReq=allocationStore.getAll(),wReq=works.getAll();
      pReq.onsuccess=()=>{purchaseRows=pReq.result||[];finish();};aReq.onsuccess=()=>{allocationRows=aReq.result||[];finish();};wReq.onsuccess=()=>{existingWorkRows=wReq.result||[];finish();};
      pReq.onerror=()=>fail("Could not read purchase records.");aReq.onerror=()=>fail("Could not read existing allocations.");wReq.onerror=()=>fail("Could not check existing challan numbers.");
      tx.oncomplete=()=>{resolve({jobCard,workOrder,allocations:rows});maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup failed:",error));};
      tx.onerror=()=>reject(tx.error||new Error("The Job Card and first challan could not be saved."));
      tx.onabort=()=>reject(tx.error||new Error("The Job Card and first challan were cancelled."));
    });
  }

  async function createJobCardWithInitialDispatches(jobCard, workOrders, movements, allocations) {
    if (!jobCard?.id) throw new Error("A Job Card is required.");
    const works = Array.isArray(workOrders) ? workOrders : [];
    const stockRows = Array.isArray(movements) ? movements : [];
    const rows = Array.isArray(allocations) ? allocations : [];
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const names = ["jobCards","workOrders","purchases","purchaseAllocations","stockMovements","activityLog"];
      const tx = db.transaction(names,"readwrite");
      const jobs=tx.objectStore("jobCards"), workStore=tx.objectStore("workOrders"), purchases=tx.objectStore("purchases");
      const allocationStore=tx.objectStore("purchaseAllocations"), movementStore=tx.objectStore("stockMovements"), logs=tx.objectStore("activityLog");
      let pending=4,purchaseRows=[],existingAllocations=[],existingJobs=[],existingWorks=[];
      let failed=false;
      const fail=msg=>{if(failed)return;failed=true;try{tx.abort();}catch(_){}reject(new Error(msg));};
      const finish=()=>{if(--pending!==0||failed)return;
        if(existingJobs.some(j=>String(j.jobCardNumber||"").trim().toLowerCase()===String(jobCard.jobCardNumber||"").trim().toLowerCase())){fail("That Job Card number is already in use.");return;}
        for(const work of works){
          const key=String(work.challanNumber||"").trim().toLowerCase();
          const process=String(work.process||"").trim().toLowerCase();
          const vendorId=String(work.vendorId||"");
          const dispatchDate=String(work.dispatchDate||"");
          const parsedDate=new Date(dispatchDate+"T00:00:00");
          const dateParts=dispatchDate.split("-").map(Number);if(!key||!process||!vendorId||dispatchDate.length!==10||dispatchDate[4]!=="-"||dispatchDate[7]!=="-"||!Number.isFinite(parsedDate.getTime())||parsedDate.getFullYear()!==dateParts[0]||parsedDate.getMonth()+1!==dateParts[1]||parsedDate.getDate()!==dateParts[2]){fail("Every initial dispatch needs a physical challan number, registered vendor, work stage and valid dispatch date.");return;}
          const expectedFy=parsedDate.getMonth()>=3?parsedDate.getFullYear():parsedDate.getFullYear()-1;
          if(work.financialYearStart!==undefined&&Number(work.financialYearStart)!==expectedFy){fail("An initial challan financial year must match its dispatch date.");return;}
          const fy=expectedFy;
          const duplicate=[...existingWorks,...works.filter(item=>item!==work)].some(item=>{
            if(item.cancelled||item.isRework||String(item.challanNumber||"").trim().toLowerCase()!==key||String(item.process||"").trim().toLowerCase()!==process||String(item.vendorId||"")===vendorId)return false;
            const otherDate=new Date(String(item.dispatchDate||"").slice(0,10)+"T00:00:00");
            const otherFy=Number.isInteger(Number(item.financialYearStart))?Number(item.financialYearStart):Number.isFinite(otherDate.getTime())?(otherDate.getMonth()>=3?otherDate.getFullYear():otherDate.getFullYear()-1):-1;
            return otherFy===fy;
          });
          if(duplicate){fail("That physical challan number is already recorded for a different vendor at this work stage in the same financial year.");return;}
          if(work.jobCardId!==jobCard.id){fail("An initial dispatch is linked to the wrong Job Card.");return;}
        }
        const byPurchase=new Map();
        for(const a of rows){if(!a.id||!a.purchaseId||a.jobCardId!==jobCard.id||!Number.isSafeInteger(Number(a.allocatedQuantity))||Number(a.allocatedQuantity)<1){fail("Every material allocation must have one purchase and a positive whole-piece quantity.");return;}if(byPurchase.has(a.purchaseId)){fail("Only one allocation row per purchase is allowed for this Job Card.");return;}byPurchase.set(a.purchaseId,a);}
        for(const [purchaseId,a] of byPurchase){const purchase=purchaseRows.find(p=>p.id===purchaseId);if(!purchase||String(purchase.materialId)!==String(a.materialId)){fail("A selected purchase does not match the component material.");return;}const used=existingAllocations.filter(x=>x.purchaseId===purchaseId).reduce((s,x)=>s+Number(x.allocatedQuantity||0),0);if(used+Number(a.allocatedQuantity)>Number(purchase.quantity||0)){fail("The allocation exceeds available pieces in "+(purchase.materialName||"the selected purchase")+".");return;}}
        const dispatchTotals={};works.forEach(w=>{const qty=Number(w.sentPieces);if(!Number.isSafeInteger(qty)||qty<1||!Number.isFinite(Number(w.cut))||Number(w.cut)<0){fail("Every initial dispatch must have a valid whole-piece quantity and component CUT.");return;}dispatchTotals[w.componentIndex]=(dispatchTotals[w.componentIndex]||0)+qty;});
        if(failed)return;
        for(const [index,qty] of Object.entries(dispatchTotals)){const allocated=rows.filter(a=>Number(a.componentIndex)===Number(index)).reduce((s,a)=>s+Number(a.allocatedQuantity||0),0);if(allocated>0&&qty>allocated){fail("Initial dispatch quantity exceeds the allocated purchase pieces for "+(jobCard.components?.[Number(index)]?.name||"a component")+".");return;}}
        const allocationState=new Map();
        rows.forEach(a=>allocationState.set(a.id,{...a,consumedQuantity:Number(a.consumedQuantity||0),consumedMetres:Number(a.consumedMetres||0)}));
        const orderedAllocations=componentIndex=>[...allocationState.values()].filter(a=>Number(a.componentIndex)===Number(componentIndex)).sort((x,y)=>(x.purchaseDate||"").localeCompare(y.purchaseDate||"")||(x.createdAt||"").localeCompare(y.createdAt||""));
        const orderedWorks=[...works].sort((x,y)=>(x.dispatchDate||"").localeCompare(y.dispatchDate||"")||(x.createdAt||"").localeCompare(y.createdAt||""));
        for(const work of orderedWorks){
          let remainingPieces=Number(work.sentPieces);
          const consumption=[];
          for(const allocation of orderedAllocations(work.componentIndex)){
            if(remainingPieces<=0)break;
            const available=Math.max(0,Number(allocation.allocatedQuantity||0)-Number(allocation.consumedQuantity||0));
            const takePieces=Math.min(available,remainingPieces);
            if(takePieces<=0)continue;
            const takeMetres=Number((takePieces*Number(work.cut||0)).toFixed(3));
            allocation.consumedQuantity=Number((Number(allocation.consumedQuantity||0)+takePieces).toFixed(3));
            allocation.consumedMetres=Number((Number(allocation.consumedMetres||0)+takeMetres).toFixed(3));
            allocation.updatedAt=new Date().toISOString();
            consumption.push({allocationId:allocation.id,consumedQuantity:takePieces,consumedMetres:takeMetres});
            remainingPieces-=takePieces;
          }
          if(remainingPieces>0&&orderedAllocations(work.componentIndex).length){fail("Initial dispatch quantity exceeds the remaining allocated purchase PCS for "+(work.componentName||"this component")+".");return;}
          if(consumption.length)work.allocationConsumption=consumption;
        }
        jobs.add(jobCard);
        allocationState.forEach(allocation=>allocationStore.add(allocation));
        rows.forEach(a=>{const dispatched=works.filter(w=>Number(w.componentIndex)===Number(a.componentIndex)).reduce((sum,w)=>sum+Number(w.sentPieces||0),0);logs.add({id:"activity-"+Date.now()+"-"+Math.random().toString(36).slice(2,8),action:"allocated",section:"purchaseAllocations",recordId:String(a.id),recordLabel:String(a.purchaseId),timestamp:new Date().toISOString(),notes:"Allocated "+a.allocatedQuantity+" PCS to "+jobCard.jobCardNumber+"; "+dispatched+" PCS dispatched initially."});});
        works.forEach(w=>{workStore.add(w);logs.add({id:"activity-"+Date.now()+"-"+Math.random().toString(36).slice(2,8),action:"created",section:"workOrders",recordId:String(w.id),recordLabel:String(w.challanNumber),timestamp:new Date().toISOString()});});
        stockRows.forEach(m=>movementStore.add(m));
        logs.add({id:"activity-"+Date.now()+"-newjob",action:"created",section:"jobCards",recordId:String(jobCard.id),recordLabel:String(jobCard.jobCardNumber),timestamp:new Date().toISOString(),notes:"Job Card created with material purchase allocations and initial processing dispatches."});
      };
      const jReq=jobs.getAll(),wReq=workStore.getAll(),pReq=purchases.getAll(),aReq=allocationStore.getAll();
      jReq.onsuccess=()=>{existingJobs=jReq.result||[];finish();};wReq.onsuccess=()=>{existingWorks=wReq.result||[];finish();};
      pReq.onsuccess=()=>{purchaseRows=pReq.result||[];finish();};aReq.onsuccess=()=>{existingAllocations=aReq.result||[];finish();};
      jReq.onerror=()=>fail("Could not check existing Job Cards.");wReq.onerror=()=>fail("Could not check existing challans.");pReq.onerror=()=>fail("Could not read purchases.");aReq.onerror=()=>fail("Could not read existing purchase allocations.");
      tx.oncomplete=()=>{resolve({jobCard,workOrders:works,allocations:rows});maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup could not be created:",error));};
      tx.onerror=()=>reject(tx.error||new Error("Job Card, allocations and initial dispatches could not be saved."));
      tx.onabort=()=>{if(!failed)reject(tx.error||new Error("Job Card creation was cancelled."));};
    });
  }

  async function createJobCardWithAllocations(jobCard, rows) {
    if (!jobCard || !jobCard.id || !String(jobCard.jobCardNumber || "").trim()) throw new Error("A valid Job Card is required.");
    const allocations=Array.isArray(rows)?rows:[],database=await openDatabase();
    return new Promise((resolve,reject)=>{
      const tx=database.transaction(["jobCards","purchases","purchaseAllocations","activityLog"],"readwrite");
      const jobs=tx.objectStore("jobCards"),purchases=tx.objectStore("purchases"),allocationStore=tx.objectStore("purchaseAllocations"),logs=tx.objectStore("activityLog");
      let jobRows=[],purchaseRows=[],existingAllocations=[],pending=3,failed=false;
      const fail=msg=>{if(failed)return;failed=true;try{tx.abort();}catch(_){}reject(new Error(msg));};
      const finish=()=>{if(--pending!==0||failed)return;
        if(jobRows.some(x=>String(x.jobCardNumber||"").trim().toLowerCase()===String(jobCard.jobCardNumber).trim().toLowerCase())){fail("That Job Card number is already in use.");return;}
        const seen=new Set();
        for(const row of allocations){const purchase=purchaseRows.find(x=>x.id===row.purchaseId),component=(jobCard.components||[])[Number(row.componentIndex)],quantity=Number(row.allocatedQuantity);
          if(!purchase||!component||!row.id||!Number.isSafeInteger(quantity)||quantity<1){fail("Every allocation needs a valid purchase, component and whole PCS quantity.");return;}
          if(seen.has(row.purchaseId)){fail("Use one allocation entry per purchase for this Job Card.");return;}seen.add(row.purchaseId);
          if(String(purchase.materialId)!==String(component.materialId||row.materialId)||String(purchase.materialName||"").trim().toLowerCase()!==String(component.materialName||"").trim().toLowerCase()){fail("The selected purchase material does not match "+component.name+".");return;}
          const already=existingAllocations.filter(x=>x.purchaseId===purchase.id).reduce((s,x)=>s+Number(x.allocatedQuantity||0),0);
          if(already+quantity>Number(purchase.quantity||0)){fail("Allocation exceeds the unallocated PCS in purchase "+(purchase.purchaseNoteNumber||purchase.batchId||purchase.id)+".");return;}
        }
        const now=new Date().toISOString();jobs.add({...jobCard,createdAt:jobCard.createdAt||now,updatedAt:now});
        allocations.forEach(row=>{const p=purchaseRows.find(x=>x.id===row.purchaseId),q=Number(row.allocatedQuantity),metres=Number((q*Number(p.cutPerPiece||0)).toFixed(3));
          allocationStore.add({...row,purchaseId:p.id,jobCardId:jobCard.id,jobCardNumber:jobCard.jobCardNumber,materialId:p.materialId,materialName:p.materialName,allocatedQuantity:q,allocatedMetres:metres,allocatedAmount:Number((metres*Number(p.ratePerMetre??p.unitRate??0)).toFixed(2)),consumedQuantity:0,consumedMetres:0,purchaseDate:p.purchaseDate||"",createdAt:now,updatedAt:now});
        });
        logs.add({id:"activity-"+Date.now()+"-job-created",action:"created",section:"jobCards",recordId:String(jobCard.id),recordLabel:String(jobCard.jobCardNumber),timestamp:now,notes:"Job Card created with "+allocations.length+" purchase allocation entries. No processing challan was created."});
      };
      const jr=jobs.getAll(),pr=purchases.getAll(),ar=allocationStore.getAll();
      jr.onsuccess=()=>{jobRows=jr.result||[];finish();};pr.onsuccess=()=>{purchaseRows=pr.result||[];finish();};ar.onsuccess=()=>{existingAllocations=ar.result||[];finish();};
      jr.onerror=()=>fail("Could not check existing Job Cards.");pr.onerror=()=>fail("Could not read purchases.");ar.onerror=()=>fail("Could not read existing allocations.");
      tx.oncomplete=()=>{resolve({jobCard,allocations});maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup failed:",error));};
      tx.onerror=()=>{if(!failed)reject(tx.error||new Error("Job Card and material allocations could not be saved."));};
      tx.onabort=()=>{if(!failed)reject(tx.error||new Error("Job Card creation was cancelled. No partial changes were saved."));};
    });
  }

  async function replaceJobCardComponentAllocations(jobCardId, componentIndex, desiredRows) {
    const rows=Array.isArray(desiredRows)?desiredRows:[];const db=await openDatabase();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(["purchaseAllocations","purchases","activityLog"],"readwrite"),store=tx.objectStore("purchaseAllocations"),purchases=tx.objectStore("purchases"),logs=tx.objectStore("activityLog");
      const aReq=store.getAll(),pReq=purchases.getAll();let oldRows=null,purchaseRows=null,pending=2;
      const fail=msg=>{try{tx.abort();}catch(_){}reject(new Error(msg));};
      const finish=()=>{if(--pending)return;const existing=oldRows.filter(a=>a.jobCardId===jobCardId&&Number(a.componentIndex)===Number(componentIndex));const byId=new Map(existing.map(a=>[a.id,a]));const desiredIds=new Set();
        for(const row of rows){const purchase=purchaseRows.find(p=>p.id===row.purchaseId);if(!purchase){fail("A selected purchase could not be found.");return;}const old=byId.get(row.id);const quantity=Number(row.allocatedQuantity);if(!Number.isSafeInteger(quantity)||quantity<0){fail("Allocation quantities must be whole numbers, zero or higher.");return;}const consumed=Number(old?.consumedQuantity||0);if(quantity<consumed-0.000001){fail("You cannot reduce an allocation below the quantity already consumed.");return;}if(String(purchase.materialId)!==String(row.materialId)){fail("The selected purchase material does not match this allocation.");return;}const otherAllocated=oldRows.filter(a=>a.purchaseId===purchase.id&&a.id!==row.id).reduce((sum,a)=>sum+Number(a.allocatedQuantity||0),0);if(otherAllocated+quantity>Number(purchase.quantity||0)){fail("This change would allocate more pieces than were purchased.");return;}if(quantity===0){if(old)store.delete(old.id);continue;}const metres=Number((quantity*Number(purchase.cutPerPiece||0)).toFixed(3)),amount=Number((metres*Number(purchase.ratePerMetre??purchase.unitRate??0)).toFixed(2));if(Number(old?.consumedMetres||0)>metres+0.001){fail("The new allocation is smaller than material already consumed.");return;}const next={...(old||row),id:old?.id||row.id||("allocation-"+Date.now()+"-"+Math.random().toString(36).slice(2,8)),purchaseId:purchase.id,jobCardId,componentIndex:Number(componentIndex),componentName:row.componentName,jobCardNumber:row.jobCardNumber,materialId:purchase.materialId,materialName:purchase.materialName,allocatedQuantity:quantity,allocatedMetres:metres,allocatedAmount:amount,consumedMetres:Number(old?.consumedMetres||0),consumedQuantity:Number(old?.consumedQuantity||0),purchaseDate:purchase.purchaseDate||"",updatedAt:new Date().toISOString(),createdAt:old?.createdAt||new Date().toISOString()};store.put(next);desiredIds.add(next.id);}
        existing.forEach(old=>{if(!desiredIds.has(old.id)&&!rows.some(row=>row.id===old.id)){if(Number(old.consumedMetres||0)>0.001)fail("An allocation with consumed material cannot be removed.");else store.delete(old.id);}});
        const allocationChanges=[];
        existing.forEach(old=>{const next=rows.find(row=>row.id===old.id);if(next){auditChanges(old,next).forEach(change=>allocationChanges.push(String(old.purchaseId||old.id)+": "+change));}else if(!desiredIds.has(old.id))allocationChanges.push(String(old.purchaseId||old.id)+": Allocation removed.");});
        rows.filter(row=>!byId.has(row.id)).forEach(row=>allocationChanges.push(String(row.purchaseId||row.id)+": Allocation created with "+row.allocatedQuantity+" PCS."));
        logs.add({id:"activity-"+Date.now()+"-"+Math.random().toString(36).slice(2,9),action:"updated",section:"purchaseAllocations",recordId:String(jobCardId),recordLabel:String(jobCardId),timestamp:new Date().toISOString(),notes:allocationChanges.length?"Allocation changes: "+allocationChanges.join("; ")+".":"Allocation review saved; no field values changed."});
      };
      aReq.onsuccess=()=>{oldRows=aReq.result||[];finish();};pReq.onsuccess=()=>{purchaseRows=pReq.result||[];finish();};
      aReq.onerror=()=>fail("Could not read current allocations.");pReq.onerror=()=>fail("Could not read purchases.");
      tx.oncomplete=()=>{resolve(true);maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup failed:",error));};tx.onerror=()=>reject(tx.error||new Error("Could not update purchase allocations."));tx.onabort=()=>reject(tx.error||new Error("Allocation update was cancelled."));
    });
  }
  async function updateChallanQuantities(challanId, quantities) {
    if (!challanId || !quantities || typeof quantities !== "object" || Array.isArray(quantities)) throw new Error("A valid challan and design quantities are required.");
    const requested=new Map(Object.entries(quantities).map(([id,value])=>[String(id),Number(value)]));
    if(!requested.size||[...requested.values()].some(value=>!Number.isSafeInteger(value)||value<1))throw new Error("Enter a positive whole-piece quantity for every design.");
    const db=await openDatabase();
    return new Promise((resolve,reject)=>{
      const names=["workOrders","stockMovements","purchaseAllocations","materials","purchases","jobCards","activityLog"];
      const tx=db.transaction(names,"readwrite"),works=tx.objectStore("workOrders"),movements=tx.objectStore("stockMovements"),allocations=tx.objectStore("purchaseAllocations"),logs=tx.objectStore("activityLog");
      let failure=null,settled=false;
      const fail=error=>{if(failure)return;failure=error instanceof Error?error:new Error(String(error));try{tx.abort();}catch(_){}};
      const requests={allWorks:works.getAll(),allMovements:movements.getAll(),allAllocations:allocations.getAll(),materials:tx.objectStore("materials").getAll(),purchases:tx.objectStore("purchases").getAll(),jobs:tx.objectStore("jobCards").getAll()};
      const values={};let pending=Object.keys(requests).length;
      const finish=()=>{
        if(--pending!==0||failure)return;
        try{
          const all=values.allWorks||[],group=all.filter(item=>!item.isRework&&String(item.challanId||"")===String(challanId));
          if(!group.length)throw new Error("This challan could not be found.");
          if(group.some(item=>item.cancelled))throw new Error("A cancelled component row exists in this challan; quantities cannot be edited.");
          const byJob=new Map();group.forEach(row=>{const id=String(row.jobCardId);if(!byJob.has(id))byJob.set(id,[]);byJob.get(id).push(row);});
          if(byJob.size!==requested.size||[...byJob.keys()].some(id=>!requested.has(id)))throw new Error("Enter one quantity for every design in this challan; no design can be skipped.");
          const jobs=values.jobs||[],stockRows=values.allMovements||[],allocationRows=values.allAllocations||[],materials=values.materials||[],purchases=values.purchases||[];
          const stamp=new Date().toISOString(),changed=[],pendingMaterialUse=new Map();
          byJob.forEach((rows,jobId)=>{
            const job=jobs.find(item=>String(item.id)===jobId);if(!job)throw new Error("A linked Job Card could not be found.");
            const next=requested.get(jobId),oldValues=new Set(rows.map(row=>Number(row.sentPieces||0)));
            if(oldValues.size!==1)throw new Error("Saved component quantities for "+(job.jobCardNumber||"a design")+" do not match; review the records before editing.");
            const previous=[...oldValues][0];
            if(rows.length!==(job.components||[]).length||job.components.some((component,index)=>!rows.some(row=>Number(row.componentIndex)===index)))throw new Error("Every component of "+(job.jobCardNumber||"this design")+" must be present before its shared quantity can be changed.");
            if(next>Number(job.plannedPieces||0))throw new Error("Quantity cannot exceed the Job Card planned PCS for "+(job.jobCardNumber||"this design")+".");
            rows.forEach(row=>{
              const received=(row.receipts||[]).reduce((sum,receipt)=>sum+Number(receipt.receivedPieces||0),0);
              if(next<received)throw new Error("Quantity for "+(job.jobCardNumber||"this design")+" cannot be lower than its "+received+" already received PCS.");
              if(next<previous&&((row.receipts||[]).some(receipt=>receipt.reworkDispatchId)||all.some(other=>other.isRework&&String(other.parentWorkOrderId)===String(row.id))))throw new Error("Quantity cannot be reduced while linked rework exists for "+(job.jobCardNumber||"this design")+".");
              const componentWorks=all.filter(item=>!item.cancelled&&!item.isRework&&String(item.jobCardId)===jobId&&Number(item.componentIndex)===Number(row.componentIndex)).sort((a,b)=>(a.createdAt||"").localeCompare(b.createdAt||""));
              const processGroups=[];
              componentWorks.forEach(item=>{const key=String(item.process||"").trim().toLowerCase();if(!processGroups.length||processGroups[processGroups.length-1].key!==key)processGroups.push({key,works:[]});processGroups[processGroups.length-1].works.push(item);});
              const currentGroupIndex=processGroups.findIndex(item=>item.key===String(row.process||"").trim().toLowerCase()&&item.works.some(work=>String(work.challanId||"")===String(challanId)));
              const nextGroup=currentGroupIndex>=0?processGroups[currentGroupIndex+1]:null;
              if(nextGroup){
                const acceptedAtCurrent=processGroups[currentGroupIndex].works.reduce((sum,work)=>sum+(work.receipts||[]).reduce((total,receipt)=>total+(receipt.qualityStatus==="Approved"||receipt.qualityStatus==="Needs rework"?Number(receipt.acceptedPieces||0)+Number(receipt.reworkAcceptedPieces||0):0),0),0);
                const sentForward=nextGroup.works.reduce((sum,work)=>sum+Number(work.sentPieces||0),0);
                if(acceptedAtCurrent<sentForward)throw new Error("The quantity cannot be changed because "+sentForward+" PCS have already been dispatched to the next process, but only "+acceptedAtCurrent+" PCS have been accepted at this stage for "+(job.jobCardNumber||"this design")+". Correct the downstream dispatch first.");
              }
            });
            if(next===previous)return;
            const added=next-previous;
            if(added>0){
              const row=rows[0],componentIndex=Number(row.componentIndex),process=String(row.process||"").trim().toLowerCase();
              const componentWorks=all.filter(item=>!item.cancelled&&!item.isRework&&String(item.jobCardId)===jobId&&Number(item.componentIndex)===componentIndex);
              const ordered=[...componentWorks].sort((a,b)=>(a.createdAt||"").localeCompare(b.createdAt||""));
              const processGroups=[];
              ordered.forEach(item=>{const key=String(item.process||"").trim().toLowerCase();if(!processGroups.length||processGroups[processGroups.length-1].key!==key)processGroups.push({key,works:[]});processGroups[processGroups.length-1].works.push(item);});
              const acceptedInProcess=key=>componentWorks.filter(item=>String(item.process||"").trim().toLowerCase()===key).reduce((sum,item)=>sum+(item.receipts||[]).reduce((total,receipt)=>total+(receipt.qualityStatus==="Approved"?Number(receipt.acceptedPieces||0):receipt.qualityStatus==="Needs rework"?Number(receipt.acceptedPieces||0)+Number(receipt.reworkAcceptedPieces||0):0),0),0);
              let stageBase=Number(job.plannedPieces||0);
              if(processGroups.length>1){
                if(processGroups[processGroups.length-1].key===process)stageBase=acceptedInProcess(processGroups[processGroups.length-2].key);
                else if(processGroups.some(item=>item.key===process))throw new Error("This component has already moved beyond the selected process; quantity cannot be increased at an earlier stage.");
                else stageBase=acceptedInProcess(processGroups[processGroups.length-1].key);
              }
              const otherSent=componentWorks.filter(item=>String(item.challanId||"")!==String(challanId)&&String(item.process||"").trim().toLowerCase()===process).reduce((sum,item)=>sum+Number(item.sentPieces||0),0);
              if(next>Math.max(0,stageBase-otherSent))throw new Error("The increased quantity exceeds the available PCS for "+(job.jobCardNumber||"this design")+" at this work stage. Available after other dispatches: "+Math.max(0,stageBase-otherSent)+".");
            }
            rows.forEach(row=>{
              const original=stockRows.find(move=>String(move.id)==="consumption-"+String(row.id));
              const componentHistory=all.filter(item=>!item.cancelled&&!item.isRework&&String(item.jobCardId)===jobId&&Number(item.componentIndex)===Number(row.componentIndex)).sort((a,b)=>(a.createdAt||"").localeCompare(b.createdAt||""));
              const isInitialProcess=componentHistory.length>0&&String(componentHistory[0].process||"").trim().toLowerCase()===String(row.process||"").trim().toLowerCase();
              if(!original&&isInitialProcess)throw new Error("The original material deduction is missing for the initial dispatch of "+(job.jobCardNumber||"this design")+" · "+(row.componentName||"component")+". Repair the stock history before changing its quantity.");
              if(original){
                if(original.reversedAt)throw new Error("The original material stock movement is reversed; quantity cannot be changed.");
                const cut=Number(row.cut);if(!Number.isFinite(cut)||cut<=0)throw new Error("The original material CUT is missing for "+(job.jobCardNumber||"this design")+" · "+(row.componentName||"component")+".");
                const oldMetres=Math.abs(Number(original.quantityMetres||0)),newMetres=Number((next*cut).toFixed(3)),delta=Number((newMetres-oldMetres).toFixed(3));
                const componentAllocations=allocationRows.filter(item=>String(item.jobCardId)===jobId&&Number(item.componentIndex)===Number(row.componentIndex));
                if(componentAllocations.some(item=>String(item.materialId)!==String(original.materialId)))throw new Error("A purchase allocation uses a different material from the original dispatch.");
                const consumption=[...(row.allocationConsumption||[])];
                if(delta>0.0001){
                  const material=materials.find(item=>String(item.id)===String(original.materialId));if(!material)throw new Error("The original material is missing from the stock register.");
                  const materialMoves=stockRows.filter(item=>String(item.materialId)===String(original.materialId));
                  const purchaseIds=new Set(materialMoves.filter(item=>item.sourceType==="purchase").map(item=>String(item.sourceId)));
                  const legacy=purchases.filter(item=>String(item.materialId)===String(original.materialId)&&!purchaseIds.has(String(item.id)));
                  const used=pendingMaterialUse.get(String(original.materialId))||0;
                  const balance=(Number(material.openingQuantity)||0)+materialMoves.reduce((sum,item)=>sum+Number(item.quantityMetres||0),0)+legacy.reduce((sum,item)=>sum+Number(item.totalMaterialMetres??(Number(item.quantity||0)*Number(item.cutPerPiece||0))),0)-used;
                  if(balance+0.0001<delta)throw new Error("Insufficient "+(material.materialName||"material")+" stock. Additional material required: "+delta+" m; available: "+Math.max(0,balance).toFixed(3)+" m.");
                  pendingMaterialUse.set(String(original.materialId),used+delta);
                  let piecesLeft=added;
                  const sorted=[...componentAllocations].sort((a,b)=>(a.purchaseDate||"").localeCompare(b.purchaseDate||"")||(a.createdAt||"").localeCompare(b.createdAt||""));
                  for(const allocation of sorted){
                    if(piecesLeft<=0)break;
                    const available=Math.max(0,Number(allocation.allocatedQuantity||0)-Number(allocation.consumedQuantity||0)),take=Math.min(available,piecesLeft);
                    if(take>0){
                      const metres=Number((take*cut).toFixed(3));
                      allocation.consumedQuantity=Number((Number(allocation.consumedQuantity||0)+take).toFixed(3));
                      allocation.consumedMetres=Number((Number(allocation.consumedMetres||0)+metres).toFixed(3));allocation.updatedAt=stamp;allocations.put(allocation);
                      consumption.push({allocationId:allocation.id,consumedQuantity:take,consumedMetres:metres});piecesLeft-=take;
                    }
                  }
                  if(piecesLeft>0)throw new Error("The increased quantity exceeds the remaining purchase allocation for "+(job.jobCardNumber||"this design")+" · "+(row.componentName||"component")+". Allocate more purchased PCS first.");
                }else if(delta< -0.0001){
                  let piecesLeft=previous-next;
                  for(let index=consumption.length-1;index>=0&&piecesLeft>0;index--){
                    const entry=consumption[index],allocation=componentAllocations.find(item=>String(item.id)===String(entry.allocationId));
                    if(!allocation)throw new Error("A consumed purchase allocation is missing; no quantity changes were saved.");
                    const take=Math.min(Number(entry.consumedQuantity||0),piecesLeft);if(take<=0)continue;
                    const metres=Number((take*cut).toFixed(3));
                    if(Number(allocation.consumedQuantity||0)+0.0001<take||Number(allocation.consumedMetres||0)+0.0001<metres)throw new Error("Purchase allocation consumption no longer matches this dispatch; no quantity changes were saved.");
                    allocation.consumedQuantity=Number(Math.max(0,Number(allocation.consumedQuantity||0)-take).toFixed(3));
                    allocation.consumedMetres=Number(Math.max(0,Number(allocation.consumedMetres||0)-metres).toFixed(3));allocation.updatedAt=stamp;allocations.put(allocation);
                    entry.consumedQuantity=Number((Number(entry.consumedQuantity||0)-take).toFixed(3));entry.consumedMetres=Number((Number(entry.consumedMetres||0)-metres).toFixed(3));piecesLeft-=take;
                  }
                  if(piecesLeft>0)throw new Error("The purchase allocation history is incomplete; no quantity changes were saved.");
                }
                row.allocationConsumption=consumption.filter(entry=>Number(entry.consumedQuantity||0)>0);
                original.quantityMetres=Number((-newMetres).toFixed(3));original.updatedAt=stamp;movements.put(original);
              }
              row.sentPieces=next;row.updatedAt=stamp;works.put(row);
            });
            changed.push({jobCardNumber:job.jobCardNumber||jobId,from:previous,to:next});
          });
          if(!changed.length)throw new Error("No design quantities were changed.");
          const first=group[0];
          logs.add({id:"activity-"+Date.now()+"-challan-qty-"+Math.random().toString(36).slice(2,9),action:"updated",section:"challans",recordId:String(challanId),recordLabel:String(first.erpReference||first.challanNumber||challanId),timestamp:stamp,notes:"Shared challan quantities updated: "+changed.map(item=>item.jobCardNumber+" "+item.from+" → "+item.to+" PCS").join("; ")+". Material stock and purchase allocations were adjusted where the original dispatch consumed stock."});
        }catch(error){fail(error);}
      };
      Object.entries(requests).forEach(([key,request])=>{request.onsuccess=()=>{values[key]=request.result;finish();};request.onerror=()=>fail(request.error||new Error("Could not verify challan quantities, receipts, stock and allocations."));});
      tx.oncomplete=()=>{if(settled)return;settled=true;resolve(true);maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup failed:",error));};
      tx.onerror=()=>{if(settled)return;settled=true;reject(failure||tx.error||new Error("Challan quantities could not be updated safely."));};
      tx.onabort=()=>{if(settled)return;settled=true;reject(failure||tx.error||new Error("Quantity correction was cancelled; no component rows were changed."));};
    });
  }

  async function updateChallanDetails(challanId, changes) {
    if (!challanId || !changes || typeof changes !== "object") throw new Error("A valid challan and its corrected details are required.");
    const nextDate=String(changes.dispatchDate||"").trim();
    const nextNumber=String(changes.challanNumber||"").trim();
    const nextVendorId=String(changes.vendorId||"").trim();
    const nextNotes=String(changes.notes||"").trim();
    if (nextDate.length!==10 || nextDate[4]!=="-" || nextDate[7]!=="-" || !nextDate.slice(0,4).split("").every(ch=>ch>="0"&&ch<="9") || !nextDate.slice(5,7).split("").every(ch=>ch>="0"&&ch<="9") || !nextDate.slice(8,10).split("").every(ch=>ch>="0"&&ch<="9") || !nextNumber || nextNumber.length>50 || !nextVendorId || nextNotes.length>1000) throw new Error("Enter a valid date, physical challan number, registered vendor and notes (maximum 1,000 characters).");
    const dateObject=new Date(nextDate+"T00:00:00");
    const dateParts=nextDate.split("-").map(Number);
    if (!Number.isFinite(dateObject.getTime()) || dateObject.getFullYear()<1000 || dateObject.getFullYear()!==dateParts[0] || dateObject.getMonth()+1!==dateParts[1] || dateObject.getDate()!==dateParts[2]) throw new Error("The challan date is invalid.");
    const fyStart=dateObject.getMonth()>=3?dateObject.getFullYear():dateObject.getFullYear()-1;
    const db=await openDatabase();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction(["workOrders","vendors","stockMovements","activityLog"],"readwrite");
      const works=tx.objectStore("workOrders"),vendors=tx.objectStore("vendors"),stock=tx.objectStore("stockMovements"),logs=tx.objectStore("activityLog");
      let failure=null,settled=false;
      const fail=error=>{if(failure)return;failure=error instanceof Error?error:new Error(String(error));try{tx.abort();}catch(_){}};
      const requests={allWorks:works.getAll(),allVendors:vendors.getAll(),allMovements:stock.getAll()};
      const values={};let pending=Object.keys(requests).length;
      const finish=()=>{
        if(--pending!==0||failure)return;
        try{
          const all=values.allWorks||[];
          const group=all.filter(item=>!item.isRework&&String(item.challanId||"")===String(challanId));
          if(!group.length)throw new Error("This challan could not be found.");
          if(group.some(item=>item.cancelled))throw new Error("A cancelled component row exists in this challan. No shared edit was applied; review its cancellation history first.");
          const first=group[0];
          if(group.some(item=>String(item.erpReference||"")!==String(first.erpReference||"")||String(item.challanNumber||"")!==String(first.challanNumber||"")||String(item.vendorId||"")!==String(first.vendorId||"")||String(item.process||"")!==String(first.process||"")||String(item.dispatchDate||"")!==String(first.dispatchDate||""))) throw new Error("The saved component rows do not agree on their shared challan details. No changes were made; please review the records.");
          const vendor=(values.allVendors||[]).find(item=>String(item.id)===nextVendorId);
          if(!vendor)throw new Error("The selected vendor is no longer in the Vendor Register.");
          if(vendor.active===false&&nextVendorId!==String(first.vendorId||""))throw new Error("A new vendor assignment must use an active vendor. Reactivate this vendor in the Vendor Register first.");
          const hasReturns=group.some(item=>(item.receipts||[]).length>0);
          if(hasReturns&&nextVendorId!==String(first.vendorId||""))throw new Error("The vendor cannot be changed after any component in this challan has a return.");
          const processKey=String(first.process||"").trim().toLowerCase();
          const duplicate=all.some(item=>{
            if(item.cancelled||item.isRework||group.some(row=>String(row.id)===String(item.id)))return false;
            if(String(item.challanNumber||"").trim().toLowerCase()!==nextNumber.toLowerCase()||String(item.process||"").trim().toLowerCase()!==processKey||String(item.vendorId||"")!==nextVendorId)return false;
            const existingDate=new Date(String(item.dispatchDate||"").slice(0,10)+"T00:00:00");
            const existingFy=Number.isInteger(Number(item.financialYearStart))?Number(item.financialYearStart):Number.isFinite(existingDate.getTime())?(existingDate.getMonth()>=3?existingDate.getFullYear():existingDate.getFullYear()-1):-1;
            return existingFy===fyStart;
          });
          if(duplicate)throw new Error("That vendor has already used this physical challan number for this work stage in the same financial year.");
          if(nextVendorId!==String(first.vendorId||"")){
            const jobIds=new Set(group.map(item=>String(item.jobCardId)));
            const conflict=all.find(item=>!item.cancelled&&!item.isRework&&!group.some(row=>String(row.id)===String(item.id))&&jobIds.has(String(item.jobCardId))&&String(item.process||"").trim().toLowerCase()===processKey&&String(item.vendorId||"")!==nextVendorId);
            if(conflict)throw new Error("One of these designs already has another active dispatch with a different vendor for this work stage.");
          }
          const now=new Date().toISOString();
          group.forEach(previous=>{
            works.put({...previous,vendorId:vendor.id,vendorName:vendor.name||"",dispatchDate:nextDate,financialYearStart:fyStart,challanNumber:nextNumber,notes:nextNotes,updatedAt:now});
            const stockMovement=(values.allMovements||[]).find(item=>String(item.id)==="consumption-"+String(previous.id));
            if(stockMovement){
              stockMovement.movementDate=nextDate;
              stockMovement.notes="Material used for first dispatch of "+(previous.componentName||"component")+" · "+(previous.process||"")+" · "+nextNumber;
              stockMovement.updatedAt=now;
              stock.put(stockMovement);
            }
            all.filter(item=>item.isRework&&String(item.parentWorkOrderId)===String(previous.id)).forEach(rework=>{
              works.put({...rework,challanNumber:nextNumber,updatedAt:now});
            });
          });
          logs.add({id:"activity-"+Date.now()+"-challan-edit-"+Math.random().toString(36).slice(2,9),action:"updated",section:"challans",recordId:String(challanId),recordLabel:String(first.erpReference||first.challanNumber||challanId),timestamp:now,notes:"Shared challan details updated for "+group.length+" component rows. Linked original material stock movement dates and challan references were updated; quantities and material balances were preserved."});
          logs.add({id:"activity-"+Date.now()+"-challan-work-"+Math.random().toString(36).slice(2,9),action:"updated",section:"workOrders",recordId:String(challanId),recordLabel:String(first.erpReference||first.challanNumber||challanId),timestamp:now,notes:"Physical challan "+first.challanNumber+" updated to "+nextNumber+"; vendor "+(first.vendorName||"")+"; date "+first.dispatchDate+" → "+nextDate+"."});
        }catch(error){fail(error);}
      };
      Object.entries(requests).forEach(([key,request])=>{request.onsuccess=()=>{values[key]=request.result;finish();};request.onerror=()=>fail(request.error||new Error("Could not load challan details and vendor records."));});
      tx.oncomplete=()=>{if(settled)return;settled=true;resolve(true);maybeCreateAutomaticBackup().catch(error=>console.warn("Automatic backup could not be created:",error));};
      tx.onerror=()=>{if(settled)return;settled=true;reject(failure||tx.error||new Error("The complete challan could not be updated."));};
      tx.onabort=()=>{if(settled)return;settled=true;reject(failure||tx.error||new Error("Challan editing was cancelled. No component rows were changed."));};
    });
  }

  async function updateWorkOrderDispatchDetails(record) {
    if (!record || !record.id) throw new Error("A valid dispatch record is required.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["workOrders", "stockMovements", "activityLog"], "readwrite");
      const works = tx.objectStore("workOrders");
      const movements = tx.objectStore("stockMovements");
      const logs = tx.objectStore("activityLog");
      const allRequest = works.getAll();
      let result = null;
      allRequest.onsuccess = () => {
        const all = allRequest.result || [];
        const previous = all.find(item => String(item.id) === String(record.id));
        if (!previous) { try { tx.abort(); } catch (_) {} reject(new Error("Dispatch not found. Refresh and try again.")); return; }
        const linkedReworks = all.filter(item => item.isRework && String(item.parentWorkOrderId) === String(record.id));
        const nextNumber = String(record.challanNumber || "").trim();
        if(nextNumber){
          const date=new Date(String(record.dispatchDate||previous.dispatchDate||"").slice(0,10)+"T00:00:00");
          const fy=Number.isInteger(Number(record.financialYearStart))?Number(record.financialYearStart):Number.isFinite(date.getTime())?(date.getMonth()>=3?date.getFullYear():date.getFullYear()-1):-1;
          const duplicate=all.some(item=>{
            if(String(item.id)===String(record.id)||item.cancelled||item.isRework)return false;
            if(String(item.challanNumber||"").trim().toLowerCase()!==nextNumber.toLowerCase()||String(item.process||previous.process||"").trim().toLowerCase()!==String(record.process||previous.process||"").trim().toLowerCase()||String(item.vendorId||"")!==String(record.vendorId||previous.vendorId||""))return false;
            const otherDate=new Date(String(item.dispatchDate||"").slice(0,10)+"T00:00:00");
            const otherFy=Number.isInteger(Number(item.financialYearStart))?Number(item.financialYearStart):Number.isFinite(otherDate.getTime())?(otherDate.getMonth()>=3?otherDate.getFullYear():otherDate.getFullYear()-1):-1;
            return otherFy===fy;
          });
          if(duplicate){try{tx.abort();}catch(_){}reject(new Error("That physical challan number is already recorded for a different vendor at this work stage in the same financial year."));return;}
        }
        const updatedAt = record.updatedAt || new Date().toISOString();
        const nextRecord = { ...record, challanNumber: nextNumber, receipts: (record.receipts || []).map(receipt =>
          receipt.reworkDispatchId ? { ...receipt, reworkChallanNumber: nextNumber } : receipt
        ) };
        const movementRequest = movements.get("consumption-" + String(previous.id));
        movementRequest.onsuccess = () => {
          const originalMovement = movementRequest.result || null;
          if (originalMovement && !originalMovement.reversedAt) {
            originalMovement.movementDate = String(nextRecord.dispatchDate || previous.dispatchDate || "").slice(0,10);
            originalMovement.notes = "Material used for first dispatch of " + (nextRecord.componentName || "component") + " · " + (nextRecord.process || "") + " · " + nextNumber;
            originalMovement.updatedAt = updatedAt;
            movements.put(originalMovement);
          }
          works.put(nextRecord);
          linkedReworks.forEach(linked => {
            works.put({ ...linked, challanNumber: nextNumber, updatedAt });
          });
          const stamp = new Date().toISOString();
          logs.add({
            id: "activity-" + Date.now() + "-dispatch-edit-" + Math.random().toString(36).slice(2, 9),
            action: "updated",
            section: "workOrders",
            recordId: String(nextRecord.id),
            recordLabel: String(nextRecord.jobCardNumber || nextRecord.challanNumber || nextRecord.id),
            timestamp: stamp,
            notes: auditChangeNotes(previous,nextRecord,"Dispatch details, linked rework references and the original material stock movement date/challan reference were updated together. Material quantities and balances were preserved.")
          });
          linkedReworks.forEach(linked => logs.add({
            id: "activity-" + Date.now() + "-rework-edit-" + Math.random().toString(36).slice(2, 9),
            action: "updated",
            section: "workOrders",
            recordId: String(linked.id),
            recordLabel: String(linked.jobCardNumber || linked.challanNumber || linked.id),
            timestamp: stamp,
            notes: "Challan number: " + String(linked.challanNumber || "(blank)") + " → " + nextNumber + ". Original challan reference updated together with its parent dispatch."
          }));
          result = nextRecord;
        };
        movementRequest.onerror = () => { try { tx.abort(); } catch (_) {} reject(movementRequest.error || new Error("Could not load the original material stock movement. No dispatch changes were saved.")); };
      };
      allRequest.onerror = () => { try { tx.abort(); } catch (_) {} reject(allRequest.error || new Error("Could not load linked dispatch history.")); };
      tx.oncomplete = () => {
        resolve(result);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error));
      };
      tx.onerror = () => reject(tx.error || new Error("Dispatch details and linked history could not be saved together."));
      tx.onabort = () => reject(tx.error || new Error("Dispatch detail correction was cancelled. No partial changes were saved."));
    });
  }

  async function cancelWorkOrderWithStock(workOrderId, reason) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["workOrders", "stockMovements", "activityLog", "purchaseAllocations"], "readwrite");
      const workOrders = transaction.objectStore("workOrders");
      const movements = transaction.objectStore("stockMovements");
      const logs = transaction.objectStore("activityLog");
      const allocations = transaction.objectStore("purchaseAllocations");
      let failure = null, settled = false;
      const fail = error => {
        if (failure) return;
        failure = error instanceof Error ? error : new Error(String(error));
        try { transaction.abort(); } catch (_) {}
      };
      const request = workOrders.get(workOrderId);
      request.onsuccess = () => {
        const record = request.result;
        if (!record) { fail(new Error("Dispatch not found.")); return; }
        if (record.cancelled) { fail(new Error("This dispatch is already cancelled.")); return; }
        if ((record.receipts || []).length) { fail(new Error("A dispatch with receipts cannot be cancelled here. Please use a controlled correction.")); return; }
        if (record.isRework) { fail(new Error("Rework dispatches must be handled through the rework workflow.")); return; }

        const consumptionRows = Array.isArray(record.allocationConsumption) ? record.allocationConsumption : [];
        const movementId = "consumption-" + record.id;
        const movementRequest = movements.get(movementId);
        movementRequest.onsuccess = () => {
          const originalMovement = movementRequest.result || null;
          if (consumptionRows.length && !originalMovement) {
            fail(new Error("The original material stock deduction for this dispatch is missing. Nothing was cancelled or restored; please review the stock history first."));
            return;
          }
          if (originalMovement && !originalMovement.reversedAt) {
            movements.add({
              id: "reversal-" + movementId,
              movementType: "adjustment",
              materialId: originalMovement.materialId,
              materialName: originalMovement.materialName,
              quantityMetres: Math.abs(Number(originalMovement.quantityMetres || 0)),
              sourceId: record.id,
              sourceType: "workOrderCancellation",
              movementDate: new Date().toISOString().slice(0, 10),
              notes: "Reversal of cancelled dispatch " + (record.challanNumber || record.id) + (reason ? " · " + String(reason).trim() : ""),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            });
            originalMovement.reversedAt = new Date().toISOString();
            movements.put(originalMovement);
          }

          let pending = consumptionRows.length;
          const finishCancellation = () => {
            if (pending !== 0 || failure) return;
            const now = new Date().toISOString();
            record.cancelled = true;
            record.cancelReason = String(reason || "").trim();
            record.cancelledAt = now;
            record.updatedAt = now;
            workOrders.put(record);
            logs.add({
              id: "activity-" + Date.now() + "-cancel-" + Math.random().toString(36).slice(2, 9),
              action: "cancelled",
              section: "workOrders",
              recordId: String(record.id),
              recordLabel: String(record.jobCardNumber || record.challanNumber || record.id),
              timestamp: now,
              notes: String(reason || "").trim()
            });
          };
          if (!pending) { finishCancellation(); return; }
          consumptionRows.forEach(item => {
            const allocationRequest = allocations.get(item.allocationId);
            allocationRequest.onsuccess = () => {
              const allocation = allocationRequest.result;
              if (!allocation) {
                fail(new Error("A purchase allocation linked to this dispatch is missing. Nothing was cancelled or restored; please review the allocation history first."));
                return;
              }
              allocation.consumedMetres = Math.max(0, Number((Number(allocation.consumedMetres || 0) - Number(item.consumedMetres || 0)).toFixed(3)));
              allocation.consumedQuantity = Math.max(0, Number((Number(allocation.consumedQuantity || 0) - Number(item.consumedQuantity || 0)).toFixed(3)));
              allocation.updatedAt = new Date().toISOString();
              allocations.put(allocation);
              pending -= 1;
              finishCancellation();
            };
            allocationRequest.onerror = () => fail(allocationRequest.error || new Error("Could not restore the cancelled dispatch allocation."));
          });
        };
        movementRequest.onerror = () => fail(movementRequest.error || new Error("Could not check the material deduction."));
      };
      request.onerror = () => fail(request.error || new Error("Could not find the dispatch."));
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(true);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error));
      };
      transaction.onerror = () => {
        if (settled) return;
        settled = true;
        reject(failure || transaction.error || new Error("Dispatch cancellation and stock reversal failed."));
      };
      transaction.onabort = () => {
        if (settled) return;
        settled = true;
        reject(failure || transaction.error || new Error("Dispatch cancellation was stopped. No partial changes were saved."));
      };
    });
  }

  async function addMaterialStockAdjustment(record) {
    if (!record || !record.id || !record.materialId) throw new Error("Choose a material and enter a valid stock correction.");
    const quantity = Number(record.quantityMetres);
    if (!Number.isFinite(quantity) || Math.abs(quantity) < 0.000001) throw new Error("Enter a non-zero stock correction quantity.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["materials", "purchases", "stockMovements", "activityLog"], "readwrite");
      const materials = tx.objectStore("materials"), purchases = tx.objectStore("purchases");
      const movements = tx.objectStore("stockMovements"), logs = tx.objectStore("activityLog");
      let failure = null, result = null, material = null, purchaseRows = null, movementRows = null;
      const fail = error => { failure = error instanceof Error ? error : new Error(String(error)); try { tx.abort(); } catch (_) {} };
      const finish = () => {
        if (!material || !purchaseRows || !movementRows || failure) return;
        if (material.missing) { fail(new Error("Material not found. Refresh and try again.")); return; }
        const recorded = new Set(movementRows.filter(item => item.sourceType === "purchase").map(item => String(item.sourceId)));
        const legacy = purchaseRows.filter(item => String(item.materialId) === String(material.id) && !recorded.has(String(item.id)))
          .reduce((sum, item) => sum + Number(item.totalMaterialMetres ?? (Number(item.quantity || 0) * Number(item.cutPerPiece || 0))), 0);
        const current = Number(material.openingQuantity || 0) + legacy + movementRows.filter(item => String(item.materialId) === String(material.id)).reduce((sum, item) => sum + Number(item.quantityMetres || 0), 0);
        if (current + quantity < -0.0001) { fail(new Error("This correction would make available stock negative. The stock was not changed.")); return; }
        const now = new Date().toISOString();
        result = { ...record, quantityMetres: Number(quantity.toFixed(3)), materialName: material.materialName || record.materialName || "", movementType: "adjustment", sourceType: "manual", createdAt: record.createdAt || now, updatedAt: now };
        movements.add(result);
        logs.add({ id: "activity-" + Date.now() + "-material-adjust-" + Math.random().toString(36).slice(2,9), action: "created", section: "stockMovements", recordId: String(result.id), recordLabel: String(material.materialName || material.id), timestamp: now, notes: "Manual stock correction: " + result.quantityMetres + " " + (material.unit || "unit") + ". " + String(result.reason || "") });
      };
      const mr = materials.get(record.materialId), pr = purchases.getAll(), sr = movements.getAll();
      mr.onsuccess = () => { material = mr.result || { missing: true }; finish(); };
      pr.onsuccess = () => { purchaseRows = pr.result || []; finish(); };
      sr.onsuccess = () => { movementRows = sr.result || []; finish(); };
      mr.onerror = () => fail(mr.error || new Error("Could not read material."));
      pr.onerror = () => fail(pr.error || new Error("Could not read purchases."));
      sr.onerror = () => fail(sr.error || new Error("Could not read material stock history."));
      tx.oncomplete = () => { resolve(result); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error)); };
      tx.onerror = () => reject(failure || tx.error || new Error("Stock correction could not be saved."));
      tx.onabort = () => reject(failure || tx.error || new Error("Stock correction was cancelled. No changes were saved."));
    });
  }

  async function migrateLegacyFinishedStock() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["jobCards", "finishedStockMovements", "activityLog"], "readwrite");
      const jobs = tx.objectStore("jobCards"), movements = tx.objectStore("finishedStockMovements"), logs = tx.objectStore("activityLog");
      const jr = jobs.getAll(), mr = movements.getAll();
      let jobRows = null, movementRows = null, result = 0, failure = null;
      const finish = () => {
        if (!jobRows || !movementRows || failure) return;
        const linked = new Set(movementRows.filter(item => item && item.jobCardId !== undefined && item.jobCardId !== null).map(item => String(item.jobCardId)));
        const now = new Date().toISOString();
        jobRows.filter(job => job && job.status === "completed" && job.completion && !linked.has(String(job.id))).forEach(job => {
          const id = "legacy-fg-" + job.id;
          movements.add({ id, movementType: "addition", quantityPieces: Math.max(0, Number(job.completion.acceptedPieces) || 0), jobCardId: job.id, jobCardNumber: job.jobCardNumber || "", designName: job.designName || "", movementDate: job.completion.completedAt || job.jobDate || now.slice(0,10), sourceType: "legacy_completion", sourceId: job.id, reason: "Existing completed Job Card carried forward into finished stock ledger.", createdAt: now });
          logs.add({ id: "activity-" + Date.now() + "-legacy-fg-" + Math.random().toString(36).slice(2,9), action: "created", section: "finishedStockMovements", recordId: id, recordLabel: String(job.designName || job.jobCardNumber || job.id), timestamp: now, notes: "Legacy completed Job Card added to the finished stock ledger." });
          linked.add(String(job.id)); result += 1;
        });
      };
      jr.onsuccess = () => { jobRows = jr.result || []; finish(); };
      mr.onsuccess = () => { movementRows = mr.result || []; finish(); };
      jr.onerror = () => { failure = jr.error || new Error("Could not read Job Cards."); try { tx.abort(); } catch (_) {} };
      mr.onerror = () => { failure = mr.error || new Error("Could not read finished stock history."); try { tx.abort(); } catch (_) {} };
      tx.oncomplete = () => { resolve(result); if (result) maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error)); };
      tx.onerror = () => reject(failure || tx.error || new Error("Legacy finished stock could not be migrated."));
      tx.onabort = () => reject(failure || tx.error || new Error("Finished stock migration was cancelled."));
    });
  }

  async function addFinishedStockAdjustment(record) {
    if (!record || !record.id || !String(record.designName || "").trim()) throw new Error("Choose a design and enter a valid finished stock correction.");
    const quantity = Number(record.quantityPieces), reason = String(record.reason || "").trim();
    if (!Number.isSafeInteger(quantity) || quantity === 0 || !reason) throw new Error("Enter a non-zero whole PCS quantity and a reason.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["finishedStockMovements", "activityLog"], "readwrite");
      const movements = tx.objectStore("finishedStockMovements"), logs = tx.objectStore("activityLog");
      const request = movements.getAll();
      let result = null, failure = null;
      request.onsuccess = () => {
        const current = (request.result || []).filter(item => String(item.designName || "Unnamed design") === String(record.designName)).reduce((sum, item) => sum + Number(item.quantityPieces || 0), 0);
        if (current + quantity < 0) { failure = new Error("This correction would make finished stock negative. The stock was not changed."); try { tx.abort(); } catch (_) {} return; }
        const now = new Date().toISOString();
        result = { ...record, quantityPieces: quantity, movementType: "adjustment", jobCardId: "", jobCardNumber: "", sourceType: "manual", createdAt: record.createdAt || now };
        movements.add(result);
        logs.add({ id: "activity-" + Date.now() + "-fg-adjust-" + Math.random().toString(36).slice(2,9), action: "created", section: "finishedStockMovements", recordId: String(result.id), recordLabel: String(result.designName), timestamp: now, notes: "Manual finished stock correction: " + quantity + " PCS. " + reason });
      };
      request.onerror = () => { failure = request.error || new Error("Could not read finished stock history."); try { tx.abort(); } catch (_) {} };
      tx.oncomplete = () => { resolve(result); maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup failed:", error)); };
      tx.onerror = () => reject(failure || tx.error || new Error("Finished stock correction could not be saved."));
      tx.onabort = () => reject(failure || tx.error || new Error("Finished stock correction was cancelled. No changes were saved."));
    });
  }

  async function requestPersistentStorage() {
    if (!navigator.storage || !navigator.storage.persist) return { supported: false, granted: false };
    return { supported: true, granted: await navigator.storage.persist() };
  }
  async function getStorageEstimate() {
    if (!navigator.storage || !navigator.storage.estimate) return null;
    return navigator.storage.estimate();
  }



  async function getAutomaticBackupSnapshots() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("backupSnapshots", "readonly");
      const request = transaction.objectStore("backupSnapshots").getAll();
      request.onsuccess = () => {
        const rows = (request.result || []).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
        resolve(rows.map(row => ({ id: row.id, createdAt: row.createdAt, recordCount: Number(row.recordCount) || 0 })));
      };
      request.onerror = () => reject(request.error || new Error("Could not read automatic backup snapshots."));
    });
  }

  async function getAutomaticBackupSnapshot(snapshotId) {
    if (!snapshotId) throw new Error("Choose an automatic snapshot first.");
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("backupSnapshots", "readonly");
      const request = transaction.objectStore("backupSnapshots").get(snapshotId);
      request.onsuccess = () => {
        if (!request.result) reject(new Error("This automatic snapshot could not be found. Refresh the list and try again."));
        else resolve(request.result);
      };
      request.onerror = () => reject(request.error || new Error("Could not open the selected automatic snapshot."));
    });
  }

  async function getAutomaticBackupStatus() {
    const snapshots = await getAutomaticBackupSnapshots();
    return { latest: snapshots[0] || null, count: snapshots.length };
  }

  function setAutomaticBackupIssue(message) {
    try {
      if (message) localStorage.setItem("garmentProductionAutomaticBackupIssue", JSON.stringify({ message: String(message), at: new Date().toISOString() }));
      else localStorage.removeItem("garmentProductionAutomaticBackupIssue");
    } catch (_) {}
  }

  async function maybeCreateAutomaticBackup(force) {
    const prefs = await get("settings", "app-preferences");
    const days = [1, 7, 14, 30].includes(Number(prefs && prefs.automaticBackupDays)) ? Number(prefs.automaticBackupDays) : 1;
    const status = await getAutomaticBackupStatus();
    const now = Date.now();
    const last = status.latest && new Date(status.latest.createdAt).getTime();
    let previousIssue = false;
    try { previousIssue = !!localStorage.getItem("garmentProductionAutomaticBackupIssue"); } catch (_) {}
    if (!force && !previousIssue && Number.isFinite(last) && now - last < days * 24 * 60 * 60 * 1000) return status.latest;

    try {
      const backup = await exportAll();
      const snapshot = {
        id: "auto-backup-" + new Date().toISOString().replace(/[^0-9]/g, ""),
        createdAt: new Date().toISOString(),
        recordCount: Object.values(backup.stores).reduce((sum, rows) => sum + rows.length, 0),
        backup
      };
      const snapshotBytes = new Blob([JSON.stringify(snapshot)]).size;
      let storageEstimate = null;
      try {
        if (navigator.storage && typeof navigator.storage.estimate === "function") storageEstimate = await navigator.storage.estimate();
      } catch (_) {}
      if (storageEstimate && Number.isFinite(storageEstimate.quota) && Number.isFinite(storageEstimate.usage)) {
        const availableBytes = Math.max(0, storageEstimate.quota - storageEstimate.usage);
        const safetyReserve = Math.max(10 * 1024 * 1024, Math.ceil(snapshotBytes * 0.2));
        if (availableBytes < snapshotBytes + safetyReserve) {
          throw new Error("Automatic snapshot skipped because this device is running low on browser storage. About " + (availableBytes / (1024 * 1024)).toFixed(1) + " MB is available, while this snapshot needs about " + (snapshotBytes / (1024 * 1024)).toFixed(1) + " MB plus a safety reserve. Your purchase documents and business records were not deleted. Free some device/browser storage and try again.");
        }
      }
      const db = await openDatabase();
      const savedSnapshot = await new Promise((resolve, reject) => {
        const transaction = db.transaction("backupSnapshots", "readwrite");
        const store = transaction.objectStore("backupSnapshots");
        store.put(snapshot);
        const allRequest = store.getAll();
        allRequest.onsuccess = () => {
          const rows = (allRequest.result || []).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
          rows.slice(10).forEach(row => store.delete(row.id));
        };
        allRequest.onerror = () => reject(allRequest.error || new Error("Could not maintain automatic backup history."));
        transaction.oncomplete = () => resolve(snapshot);
        transaction.onerror = () => reject(transaction.error || new Error("Automatic backup could not be saved."));
        transaction.onabort = () => reject(transaction.error || new Error("Automatic backup was cancelled."));
      });
      setAutomaticBackupIssue("");
      return savedSnapshot;
    } catch (error) {
      const message = error && error.name === "QuotaExceededError"
        ? "Automatic snapshot could not be saved because browser storage is full. Your original purchase documents and business records were not deleted. Free some device/browser storage and try again."
        : (error && error.message) || "Automatic snapshot could not be saved.";
      setAutomaticBackupIssue(message);
      throw error;
    }
  }

  async function exportAll() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAMES, "readonly");
      const backup = { format: "garment-production-backup", version: 1, databaseVersion: DB_VERSION, createdAt: new Date().toISOString(), stores: {} };
      STORE_NAMES.forEach(name => {
        const request = transaction.objectStore(name).getAll();
        request.onsuccess = () => { backup.stores[name] = request.result; };
        request.onerror = () => reject(request.error || new Error("Could not read " + name + " records."));
      });
      transaction.oncomplete = () => resolve(backup);
      transaction.onerror = () => reject(transaction.error || new Error("Could not create backup."));
      transaction.onabort = () => reject(transaction.error || new Error("Backup was cancelled."));
    });
  }

  function validateBackupRelationships(stores) {
    const issues = [];
    const byId = name => new Map((stores[name] || []).map(record => [String(record.id), record]));
    const jobs = byId("jobCards");
    const designs = byId("designs");
    const vendors = byId("vendors");
    const materials = byId("materials");
    const purchases = byId("purchases");
    const works = byId("workOrders");
    const costings = byId("costing");
    const allocations = stores.purchaseAllocations || [];
    const movements = stores.stockMovements || [];
    const expenses = stores.expenses || [];
    const add = (section, id, message) => issues.push(section + " · " + String(id || "Record") + ": " + message);

    (stores.purchases || []).forEach(purchase => {
      if (purchase.materialId && !materials.has(String(purchase.materialId))) add("Purchases", purchase.id, "linked material was not found.");
      if (purchase.jobCardId && !jobs.has(String(purchase.jobCardId))) add("Purchases", purchase.id, "linked Job Card was not found.");
      if (purchase.vendorId && !vendors.has(String(purchase.vendorId))) add("Purchases", purchase.id, "linked vendor was not found.");
      if (purchase.jobCardId && purchase.componentIndex !== null && purchase.componentIndex !== undefined) {
        const job = jobs.get(String(purchase.jobCardId));
        if (job && (!Array.isArray(job.components) || !job.components[Number(purchase.componentIndex)])) add("Purchases", purchase.id, "linked Job Card component was not found.");
      }
    });

    const allocatedByPurchase = new Map();
    allocations.forEach(allocation => {
      const purchase = purchases.get(String(allocation.purchaseId));
      const job = jobs.get(String(allocation.jobCardId));
      if (!purchase) add("Purchase allocations", allocation.id, "source purchase was not found.");
      if (!job) add("Purchase allocations", allocation.id, "linked Job Card was not found.");
      if (purchase && allocation.materialId && purchase.materialId && String(allocation.materialId) !== String(purchase.materialId)) add("Purchase allocations", allocation.id, "material does not match its source purchase.");
      if (allocation.materialId && !materials.has(String(allocation.materialId))) add("Purchase allocations", allocation.id, "linked material was not found.");
      if (job && (!Number.isSafeInteger(Number(allocation.componentIndex)) || Number(allocation.componentIndex) < 0 || !Array.isArray(job.components) || !job.components[Number(allocation.componentIndex)])) add("Purchase allocations", allocation.id, "linked Job Card component was not found.");
      if (purchase) allocatedByPurchase.set(String(purchase.id), (allocatedByPurchase.get(String(purchase.id)) || 0) + Number(allocation.allocatedQuantity || 0));
    });
    allocatedByPurchase.forEach((quantity, purchaseId) => {
      const purchase = purchases.get(purchaseId);
      if (purchase && Number.isFinite(Number(purchase.quantity)) && quantity > Number(purchase.quantity) + 0.001) add("Purchase allocations", purchaseId, "combined allocated PCS exceed the purchased PCS.");
    });

    (stores.workOrders || []).forEach(work => {
      if (!work.jobCardId || !jobs.has(String(work.jobCardId))) add("Vendor dispatches", work.id, "linked Job Card was not found.");
      if (work.vendorId && !vendors.has(String(work.vendorId))) add("Vendor dispatches", work.id, "linked vendor was not found.");
      if (work.isRework) {
        const parent = works.get(String(work.parentWorkOrderId));
        if (!parent) add("Rework dispatches", work.id, "original challan was not found.");
        else {
          const receipt = (Array.isArray(parent.receipts) ? parent.receipts : []).find(item => String(item.id) === String(work.parentReceiptId));
          if (!work.parentReceiptId || !receipt) add("Rework dispatches", work.id, "linked original receipt was not found.");
          if (String(parent.jobCardId) !== String(work.jobCardId)) add("Rework dispatches", work.id, "original challan belongs to a different Job Card.");
          if (Number(parent.componentIndex) !== Number(work.componentIndex) || String(parent.process || "").trim().toLowerCase() !== String(work.process || "").trim().toLowerCase()) add("Rework dispatches", work.id, "rework must remain linked to the same component and production stage.");
          if (parent.isRework || work.isRework !== true) add("Rework dispatches", work.id, "nested or incorrectly labelled rework is not supported.");
          if (receipt && Number(work.sentPieces) !== Number(receipt.rejectedPieces)) add("Rework dispatches", work.id, "rework quantity does not match the rejected quantity on its original receipt.");
          if (receipt && receipt.reworkDispatchId && String(receipt.reworkDispatchId) !== String(work.id)) add("Rework dispatches", work.id, "original receipt points to a different rework challan.");
        }
      }
      const receipts = Array.isArray(work.receipts) ? work.receipts : [];
      let totalReceived = 0;
      receipts.forEach(receipt => {
        const received = Number(receipt.receivedPieces), accepted = Number(receipt.acceptedPieces), rejected = Number(receipt.rejectedPieces);
        if (!Number.isSafeInteger(received) || received < 1 || !Number.isSafeInteger(accepted) || accepted < 0 || !Number.isSafeInteger(rejected) || rejected < 0 || accepted + rejected !== received) add("Vendor receipts", receipt.id, "received, accepted and rejected PCS must be valid whole numbers that add up.");
        totalReceived += Number.isFinite(received) ? received : 0;
        if (receipt.qualityStatus && !["Pending review","Approved","Needs rework"].includes(receipt.qualityStatus)) add("Vendor receipts", receipt.id, "quality review status is unsupported.");
        if (receipt.qualityStatus === "Needs rework" && rejected < 1) add("Vendor receipts", receipt.id, "a rework review must include at least one rejected piece.");
        if (!receipt.reworkDispatchId) return;
        const rework = works.get(String(receipt.reworkDispatchId));
        if (!rework) add("Vendor receipts", receipt.id, "linked rework challan was not found.");
        else if (!rework.isRework || String(rework.parentWorkOrderId) !== String(work.id) || String(rework.parentReceiptId) !== String(receipt.id) || Number(rework.sentPieces) !== rejected) add("Vendor receipts", receipt.id, "rework challan does not match this original challan, receipt and rejected quantity.");
      });
      if (Number.isFinite(Number(work.sentPieces)) && totalReceived > Number(work.sentPieces)) add("Vendor receipts", work.id, "combined receipt quantities exceed the dispatched PCS.");
    });

    let totalAttachmentBytes = 0;
    (stores.attachments || []).forEach(attachment => {
      const isChallan=attachment.attachmentType==="challan"||Boolean(attachment.challanId);
      const isPurchase=attachment.attachmentType==="purchase"||Boolean(attachment.purchaseId);
      if(!isChallan&&!isPurchase){add("Attachments",attachment.id,"attachment type or linked record is missing.");return;}
      if(isChallan){
        const challanRows=(stores.workOrders||[]).filter(work=>String(work.challanId||work.id||"")===String(attachment.challanId||""));
        if(!attachment.challanId||!challanRows.length)add("Attachments",attachment.id,"linked challan was not found.");
        const linkedJobs=Array.isArray(attachment.jobCardIds)?attachment.jobCardIds:[];
        linkedJobs.forEach(jobId=>{
          if(!jobs.has(String(jobId)))add("Attachments",attachment.id,"linked Job Card "+String(jobId)+" was not found.");
          else if(challanRows.length&&!challanRows.some(work=>String(work.jobCardId)===String(jobId)))add("Attachments",attachment.id,"linked Job Card does not belong to the attached challan.");
        });
      }
      if(isPurchase&&!purchases.has(String(attachment.purchaseId||"")))add("Attachments",attachment.id,"linked purchase was not found.");
      const allowedCategories=["EMB Challan","Handwork Challan","Stitching Challan","Return Proof","Colour Reference","Purchase Documents","Other Documents"];
      if(!allowedCategories.includes(String(attachment.category||"")))add("Attachments",attachment.id,"document category is missing or unsupported.");
      if(typeof attachment.name!=="string"||!attachment.name.trim())add("Attachments",attachment.id,"document filename is missing.");
      const dataUrl=typeof attachment.dataUrl==="string"?attachment.dataUrl:"";
      const dataMatch=dataUrl.match(/^data:(application\/pdf|image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+=*)$/i);
      if(!dataMatch)add("Attachments",attachment.id,"document content is missing or is not a supported base64 PDF/image.");
      const size=Number(attachment.size);
      if(!Number.isSafeInteger(size)||size<1||size>4*1024*1024)add("Attachments",attachment.id,"document size is missing or outside the 4 MB limit.");
      else{
        totalAttachmentBytes+=size;
        if(dataMatch){
          const payload=dataMatch[2],decodedBytes=Math.floor(payload.length*3/4)-(payload.endsWith("==")?2:payload.endsWith("=")?1:0);
          if(Math.abs(decodedBytes-size)>2)add("Attachments",attachment.id,"recorded document size does not match its stored content.");
        }
      }
    });
    if (totalAttachmentBytes > 50 * 1024 * 1024) add("Attachments", "Backup", "combined challan attachments exceed the 50 MB app limit.");

    (stores.costing || []).forEach(record => {
      if (record.jobCardId && !jobs.has(String(record.jobCardId))) add("Costing", record.id, "linked Job Card was not found.");
    });
    expenses.forEach(expense => {
      const materialId = expense.materialId || expense.linkedMaterialId || expense.material?.id;
      if (materialId && !materials.has(String(materialId))) add("Expenses", expense.id, "linked material was not found.");
    });
    movements.forEach(movement => {
      if (movement.materialId && !materials.has(String(movement.materialId))) add("Stock movements", movement.id, "linked material was not found.");
      if (movement.jobCardId && !jobs.has(String(movement.jobCardId))) add("Stock movements", movement.id, "linked Job Card was not found.");
      if (movement.sourceType === "purchase" && movement.sourceId && !purchases.has(String(movement.sourceId))) add("Stock movements", movement.id, "source purchase was not found.");
      if (movement.sourceType === "workOrder" && movement.sourceId && !works.has(String(movement.sourceId))) add("Stock movements", movement.id, "source challan was not found.");
    });

    const finishedBalances = new Map();
    (stores.finishedStockMovements || []).forEach(movement => {
      const label = movement.designName || movement.jobCardNumber || movement.id || "Finished Stock movement";
      const quantity = Number(movement.quantityPieces);
      if (!Number.isSafeInteger(quantity) || quantity === 0) add("Finished Stock movements", movement.id, "PCS quantity must be a non-zero whole number.");
      if (typeof movement.designName !== "string" || !movement.designName.trim()) add("Finished Stock movements", movement.id, "design name is missing.");
      const dateText = String(movement.movementDate || "");
      const dateMatch = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(dateText);
      const validDate = !!dateMatch && (() => {
        const year = Number(dateMatch[1]), month = Number(dateMatch[2]), day = Number(dateMatch[3]);
        const date = new Date(Date.UTC(year, month - 1, day));
        return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
      })();
      if (!validDate) add("Finished Stock movements", movement.id, "movement date is missing or is not a valid calendar date in YYYY-MM-DD format.");
      if (["job_completion", "job_reopen", "legacy_completion"].includes(String(movement.sourceType || ""))) {
        if (!movement.jobCardId || !jobs.has(String(movement.jobCardId))) add("Finished Stock movements", movement.id, "linked Job Card was not found.");
      }
      if (Number.isSafeInteger(quantity) && typeof movement.designName === "string" && movement.designName.trim()) {
        const designKey = movement.designName.trim();
        finishedBalances.set(designKey, (finishedBalances.get(designKey) || 0) + quantity);
      }
    });
    finishedBalances.forEach((balance, designName) => {
      if (balance < 0) add("Finished Stock", designName, "finished stock movement history produces a negative balance (" + balance + " PCS).");
    });

    if (issues.length) {
      const shown = issues.slice(0, 10).map(item => "• " + item).join("\\n");
      const extra = issues.length > 10 ? "\\n…and " + (issues.length - 10) + " more issue(s)." : "";
      throw new Error("This backup contains broken links. No existing data was changed:\\n" + shown + extra);
    }
  }

  async function restoreAll(backup) {
    if (!backup || backup.format !== "garment-production-backup" || backup.version !== 1 || !backup.stores || typeof backup.stores !== "object") {
      throw new Error("This file is not a supported Garment Production backup.");
    }
    const supplied = Object.keys(backup.stores).sort();
    const expected = STORE_NAMES.slice().sort();
    const version7Compatible = expected.filter(name => name !== "finishedStockMovements").sort();
    const version4Compatible = expected.filter(name => name !== "stockMovements" && name !== "purchaseAllocations" && name !== "finishedStockMovements").sort();
    const version6Compatible = expected.filter(name => name !== "purchaseAllocations" && name !== "finishedStockMovements").sort();
    const version3Compatible = expected.filter(name => name !== "stockMovements" && name !== "activityLog" && name !== "finishedStockMovements").sort();
    const matchesCurrent = supplied.length === expected.length && supplied.every((name, index) => name === expected[index]);
    const matchesVersion7 = supplied.length === version7Compatible.length && supplied.every((name,index)=>name===version7Compatible[index]);
    const matchesVersion6 = supplied.length === version6Compatible.length && supplied.every((name,index)=>name===version6Compatible[index]);
    const matchesVersion4 = supplied.length === version4Compatible.length && supplied.every((name, index) => name === version4Compatible[index]);
    const matchesVersion3 = supplied.length === version3Compatible.length && supplied.every((name, index) => name === version3Compatible[index]);
    if (!matchesCurrent && !matchesVersion7 && !matchesVersion6 && !matchesVersion4 && !matchesVersion3) {
      throw new Error("The backup does not contain the data sections required by this app version. No data was changed.");
    }
    if (!backup.stores.activityLog) backup.stores.activityLog = [];
    if (!backup.stores.stockMovements) backup.stores.stockMovements = [];
    if (!backup.stores.purchaseAllocations) backup.stores.purchaseAllocations = [];
    if (!backup.stores.finishedStockMovements) backup.stores.finishedStockMovements = [];
    for (const name of STORE_NAMES) {
      const records = backup.stores[name];
      if (!Array.isArray(records)) throw new Error("The backup section " + name + " is invalid.");
      const ids = new Set();
      for (const record of records) {
        if (!record || typeof record !== "object" || typeof record.id !== "string" && typeof record.id !== "number" || String(record.id).length === 0 || ids.has(String(record.id))) {
          throw new Error("The backup contains a missing or duplicate record ID in " + name + ". No data was changed.");
        }
        ids.add(String(record.id));
      }
    }
    validateBackupRelationships(backup.stores);
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAMES, "readwrite");
      STORE_NAMES.forEach(name => {
        const store = transaction.objectStore(name);
        store.clear();
        backup.stores[name].forEach(record => store.put(record));
      });
      transaction.objectStore("activityLog").add({
        id: "activity-" + Date.now() + "-restore-" + Math.random().toString(36).slice(2, 9),
        action: "restored",
        section: "backup",
        recordId: "backup-restore",
        recordLabel: "Complete backup restore",
        timestamp: new Date().toISOString(),
        notes: "All application records were replaced from a validated backup file."
      });
      transaction.oncomplete = () => {
        resolve(true);
        maybeCreateAutomaticBackup(true).catch(error => console.warn("Post-restore automatic snapshot could not be created:", error));
      };
      transaction.onerror = () => reject(transaction.error || new Error("Restore failed. Your existing records were not replaced."));
      transaction.onabort = () => reject(transaction.error || new Error("Restore was cancelled. Your existing records were not replaced."));
    });
  }

  async function removeMaterialWithHistory(materialId) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(["materials", "purchases", "stockMovements", "expenses", "activityLog"], "readwrite");
      const materials = transaction.objectStore("materials");
      const purchases = transaction.objectStore("purchases");
      const movements = transaction.objectStore("stockMovements");
      const expenses = transaction.objectStore("expenses");
      const logs = transaction.objectStore("activityLog");
      const request = materials.get(materialId);
      request.onsuccess = () => {
        const material = request.result;
        if (!material) { transaction.abort(); reject(new Error("Material not found.")); return; }
        const purchaseRequest = purchases.getAll();
        const movementRequest = movements.getAll();
        const expenseRequest = expenses.getAll();
        let linkedPurchases = null, linkedMovements = null, linkedExpenses = null;
        const finish = () => {
          if (!linkedPurchases || !linkedMovements || !linkedExpenses) return;
          const referenced = linkedPurchases.some(row => String(row.materialId) === String(materialId)) ||
            linkedMovements.some(row => String(row.materialId) === String(materialId)) ||
            linkedExpenses.some(row => String(row.materialId || row.material?.id || row.linkedMaterialId || "") === String(materialId));
          if (referenced) {
            material.archived = true;
            material.archivedAt = new Date().toISOString();
            material.updatedAt = material.archivedAt;
            materials.put(material);
          } else {
            materials.delete(materialId);
          }
          logs.add({
            id: "activity-" + Date.now() + "-material-" + Math.random().toString(36).slice(2, 9),
            action: referenced ? "archived" : "deleted",
            section: "materials",
            recordId: String(materialId),
            recordLabel: String(material.materialName || materialId),
            timestamp: new Date().toISOString(),
            notes: referenced ? "Material hidden from new use; historical purchases and stock movements retained." : "Unused material permanently deleted."
          });
        };
        purchaseRequest.onsuccess = () => { linkedPurchases = purchaseRequest.result || []; finish(); };
        movementRequest.onsuccess = () => { linkedMovements = movementRequest.result || []; finish(); };
        expenseRequest.onsuccess = () => { linkedExpenses = expenseRequest.result || []; finish(); };
        purchaseRequest.onerror = () => { try { transaction.abort(); } catch (_) {} reject(purchaseRequest.error || new Error("Could not check linked purchases.")); };
        movementRequest.onerror = () => { try { transaction.abort(); } catch (_) {} reject(movementRequest.error || new Error("Could not check stock history.")); };
        expenseRequest.onerror = () => { try { transaction.abort(); } catch (_) {} reject(expenseRequest.error || new Error("Could not check linked expenses.")); };
      };
      request.onerror = () => reject(request.error || new Error("Could not find material."));
      transaction.oncomplete = () => {
        resolve(true);
        maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup could not be created:", error));
      };
      transaction.onerror = () => reject(transaction.error || new Error("Material could not be deleted safely."));
      transaction.onabort = () => reject(transaction.error || new Error("Material deletion was cancelled."));
    });
  }

  function add(storeName, record) {
    if (!record || typeof record !== "object" || !record.id) return Promise.reject(new Error("Each record must have a unique id."));
    return writeWithAudit(storeName, "add", record);
  }
  function save(storeName, record) {
    if (!record || typeof record !== "object" || !record.id) return Promise.reject(new Error("Each record must have a unique id."));
    return writeWithAudit(storeName, "save", record);
  }
  function get(storeName, id) { return runRequest(storeName, "readonly", store => store.get(id)); }
  function getAll(storeName) { return runRequest(storeName, "readonly", store => store.getAll()); }
  function remove(storeName, id) { return writeWithAudit(storeName, "delete", id); }


  window.GarmentDB = Object.freeze({
    open: openDatabase, add, save, get, getAll, createReworkDispatchWithLink, addWorkOrderReceiptWithRework, updateReceiptReviewWithRework, closeReworkWithHistory, createCostingRevision, completeJobCard, reopenCompletedJobCard, approveCostingVersion, remove, removeUnusedJobCard, cancelJobCardSafely, updateWorkOrderDispatchDetails, updateChallanDetails, updateChallanQuantities, correctWorkOrderReceipt, savePurchaseWithStock, savePurchasesWithStock, removePurchaseWithStock, addWorkOrderWithStock, addWorkOrdersWithStock, createJobCardWithFirstDispatch, createJobCardWithInitialDispatches, createJobCardWithAllocations, replaceJobCardComponentAllocations, cancelWorkOrderWithStock, cancelWorkOrdersWithStock, updateJobCardWithLinkedNumber, exportAll, restoreAll, maybeCreateAutomaticBackup, getAutomaticBackupStatus, getAutomaticBackupSnapshots, getAutomaticBackupSnapshot, removeMaterialWithHistory, addMaterialStockAdjustment, migrateLegacyFinishedStock, addFinishedStockAdjustment,
    requestPersistentStorage, getStorageEstimate, stores: STORE_NAMES.slice()
  });

  window.addEventListener("load", () => {
    requestPersistentStorage().then(result => {
      if (result.supported && !result.granted) console.warn("Persistent storage was not granted. Please keep separate backups.");
    }).catch(error => console.warn("Could not request persistent storage:", error));
    maybeCreateAutomaticBackup().catch(error => console.warn("Automatic backup check failed:", error));
  });
})();
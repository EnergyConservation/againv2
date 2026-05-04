const state = {
            requests: [],
            schedules: [],
            dispatchLogs: [],
            vehicles: [],
            drivers: [],
            notifications: [],
            auditLogs: [],
            deletedExportRows: [],
            deletedAuditLogs: [],
            currentRole: 'secondary'
        };
        let syncInProgress = false;
        let pendingSyncJob = null;
        let syncDebounceTimer = null;
        let lastSyncStamp = '';

        // --- 10/10 UPGRADE: Safe Local Memory Trimming ---
        function trimLocalMemory() {
            // Keeps localStorage small without deleting records that have not been archived.
            // Old completed records are trimmed only after they appear in the local Google export archive.
            const exportedRows = getGoogleExportArchive();
            if (!exportedRows.length) return;

            const ninetyDaysAgo = new Date();
            ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
            const cutoffTime = ninetyDaysAgo.getTime();

            const exportedTrackingNumbers = new Set(
                exportedRows
                    .map(row => String(row?.['Tracking No.'] || '').trim().toUpperCase())
                    .filter(Boolean)
            );
            const exportedArchiveKeys = new Set(exportedRows.map(getArchiveRowKey));

            function isOlderThanCutoff(value) {
                const parsed = new Date(value || 0).getTime();
                return Number.isFinite(parsed) && parsed > 0 && parsed < cutoffTime;
            }

            function requestIsExported(request) {
                if (!request) return false;
                const trackingNo = String(request.trackingNumber || '').trim().toUpperCase();
                if (trackingNo && exportedTrackingNumbers.has(trackingNo)) return true;

                const fallbackKey = [
                    '',
                    request.trackingNumber || '',
                    request.dateNeeded || request.requestDate || '',
                    request.timeNeededRange || request.timeNeeded || request.requestTime || '',
                    request.office || '',
                    routeText(request) || ''
                ].join('||');
                return exportedArchiveKeys.has(fallbackKey);
            }

            const removableCompletedScheduleIds = new Set();
            state.schedules.forEach(schedule => {
                const request = getRequestById(schedule.requestId);
                const ageSource = schedule.createdAt || request?.createdAt || request?.dateNeeded || '';
                if (schedule.status === 'Completed' && isOlderThanCutoff(ageSource) && requestIsExported(request)) {
                    removableCompletedScheduleIds.add(schedule.id);
                }
            });

            if (!removableCompletedScheduleIds.size) return;

            state.dispatchLogs = state.dispatchLogs.filter(log => !removableCompletedScheduleIds.has(log.scheduleId));
            state.schedules = state.schedules.filter(schedule => !removableCompletedScheduleIds.has(schedule.id));
            state.requests = state.requests.filter(request => {
                const stillHasSchedule = state.schedules.some(schedule => schedule.requestId === request.id);
                const safeToTrimRequest = requestIsExported(request) && isOlderThanCutoff(request.createdAt || request.dateNeeded || request.requestDate || '');
                return stillHasSchedule || !safeToTrimRequest;
            });
        }

        // --- 10/10 UPGRADE: Cryptographic PIN Hashing ---
        async function hashPIN(pin) {
            const msgBuffer = new TextEncoder().encode(pin);
            const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
        }

        // --- 10/10 UPGRADE: UX Loading States ---
        function setButtonLoading(btnId, isLoading, defaultText = '') {
            const btn = document.getElementById(btnId);
            if (!btn) return;
            if (isLoading) {
                if (!btn.dataset.originalText) btn.dataset.originalText = btn.textContent;
                btn.textContent = 'Working...';
                btn.disabled = true;
            } else {
                btn.textContent = btn.dataset.originalText || defaultText;
                btn.disabled = false;
            }
        }

        // --- 10/10 UPGRADE: Debounce search inputs to save CPU ---
        function debounce(func, wait) {
            let timeout;
            return function executedFunction(...args) {
                const later = () => { clearTimeout(timeout); func(...args); };
                clearTimeout(timeout);
                timeout = setTimeout(later, wait);
            };
        }

        function uid(prefix) {
            return prefix + '_' + Math.random().toString(36).slice(2, 10);
        }

        function generateTrackingNumber() {
            const now = new Date();
            const y = now.getFullYear();
            const m = String(now.getMonth() + 1).padStart(2, '0');
            const d = String(now.getDate()).padStart(2, '0');
            let trackingNumber = '';
            do {
                const randomPart = Math.random().toString(36).slice(2, 6).toUpperCase();
                trackingNumber = `TRK-${y}${m}${d}-${randomPart}`;
            } while (state.requests.some(request => request.trackingNumber === trackingNumber));
            return trackingNumber;
        }

        function ensureTrackingNumber() {
            const trackingInput = document.getElementById('trackingNumber');
            if (trackingInput && !trackingInput.value.trim()) {
                trackingInput.value = generateTrackingNumber();
            }
        }

        function formatDateInputValue(date = new Date()) {
            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const day = String(date.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        }

        function formatTimeInputValue(date = new Date()) {
            const hour = String(date.getHours()).padStart(2, '0');
            const minute = String(date.getMinutes()).padStart(2, '0');
            return hour + ':' + minute;
        }

        function getCurrentTimeValue() {
            return formatTimeInputValue(new Date());
        }

        function parseTimeRangeInput(value) {
            const raw = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
            if (!raw) return null;
            const parts = raw.split(/\s*(?:to|-)\s*/i).filter(Boolean);
            if (parts.length < 2) return null;
            const start = normalizeTimeValue(parts[0]);
            const end = normalizeTimeValue(parts[1]);
            if (!start || !end) return null;
            let duration = (timeToMinutes(end) - timeToMinutes(start)) / 60;
            if (duration <= 0) duration += 24;
            return { start, end, duration, label: formatTimeSafe(start) + ' to ' + formatTimeSafe(end) };
        }

        function normalizeTimeNeededFieldOrNow(field, durationField = null) {
            const fallbackStart = getCurrentTimeValue();
            const fallbackDuration = Number(durationField?.value || 1) || 1;
            if (!field) {
                return { start: fallbackStart, end: calculateEndTime(fallbackStart, fallbackDuration), duration: fallbackDuration, label: formatTimeNeededRange(fallbackStart, fallbackDuration) };
            }
            const range = parseTimeRangeInput(field.value);
            if (range) {
                field.value = range.label;
                if (durationField) durationField.value = String(Math.max(1, Math.round(range.duration * 100) / 100));
                return range;
            }
            const start = normalizeTimeValue(field.value) || fallbackStart;
            const duration = fallbackDuration;
            const end = calculateEndTime(start, duration);
            const label = formatTimeSafe(start) + ' to ' + formatTimeSafe(end);
            field.value = label;
            return { start, end, duration, label };
        }

        function firstValidTimeValue(...values) {
            for (const value of values) {
                const normalized = normalizeTimeValue(value);
                if (normalized) return normalized;
            }
            return getCurrentTimeValue();
        }

        function firstValidTimeLabel(...values) {
            return formatTimeSafe(firstValidTimeValue(...values));
        }

        function formatTimeForSheet(...values) {
            const label = firstValidTimeLabel(...values);
            return label && label !== '-' ? label.replace(/\s+/g, ' ').trim().toUpperCase() : formatTimeSafe(getCurrentTimeValue()).toUpperCase();
        }

        function formatTimeForGoogleSheetsCell(value) {
            const rawLabel = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
            const label = /\bto\b/i.test(rawLabel)
                ? rawLabel.replace(/\s+to\s+/i, ' to ')
                : formatTimeForSheet(value);
            const safeLabel = String(label || formatTimeForSheet(getCurrentTimeValue()))
                .replace(/\s+/g, ' ')
                .trim()
                .replace(/"/g, '""');
            return '="' + safeLabel + '"';
        }

        function buildGoogleSheetsExportValues(sheet) {
            const values = Array.isArray(sheet?.values) ? sheet.values : [];
            if (!values.length) return values;
            const headers = values[0] || [];
            const timeColumns = new Set(['Time', 'Time Needed']);
            const timeColumnIndexes = headers
                .map((header, index) => timeColumns.has(header) ? index : -1)
                .filter(index => index >= 0);

            return values.map((row, rowIndex) => {
                if (rowIndex === 0) return row;
                return row.map((cell, cellIndex) => timeColumnIndexes.includes(cellIndex)
                    ? formatTimeForGoogleSheetsCell(cell)
                    : cell);
            });
        }

        function getGoogleExportArchive() {
            try {
                const saved = JSON.parse(localStorage.getItem(GOOGLE_EXPORT_ARCHIVE_KEY) || '[]');
                return Array.isArray(saved) ? saved : [];
            } catch (err) {
                return [];
            }
        }

        function saveGoogleExportArchive(rows) {
            const safeRows = Array.isArray(rows) ? rows : [];
            localStorage.setItem(GOOGLE_EXPORT_ARCHIVE_KEY, JSON.stringify(safeRows));
        }

        function getArchiveRowKey(row) {
            return [
                row?.['Batch ID'] || '',
                row?.['Tracking No.'] || '',
                row?.['Date Needed'] || row?.['Date'] || '',
                row?.['Time Needed'] || row?.['Time'] || '',
                row?.['Office'] || '',
                row?.['Route'] || ''
            ].join('||');
        }

        function mergeArchiveRows(existingRows, incomingRows) {
            const merged = [];
            const seen = new Set();
            [...(Array.isArray(existingRows) ? existingRows : []), ...(Array.isArray(incomingRows) ? incomingRows : [])].forEach(row => {
                if (!row || typeof row !== 'object') return;
                const key = getArchiveRowKey(row);
                if (seen.has(key)) return;
                seen.add(key);
                merged.push(row);
            });
            return merged;
        }

        function compareExportRows(a, b) {
            const dateA = String(a?.['Date Needed'] || a?.Date || '');
            const dateB = String(b?.['Date Needed'] || b?.Date || '');
            const dateDiff = dateB.localeCompare(dateA);
            if (dateDiff !== 0) return dateDiff;
            return String(b?.['Batch ID'] || '').localeCompare(String(a?.['Batch ID'] || ''));
        }

        function normalizeExportDateKey(value) {
            if (value instanceof Date && !Number.isNaN(value.getTime())) {
                return formatDateInputValue(value);
            }
            const raw = String(value == null ? '' : value).trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
            const parsed = new Date(raw);
            return Number.isNaN(parsed.getTime()) ? '' : formatDateInputValue(parsed);
        }

        function formatExportDateLabel(dateKey) {
            return dateKey ? formatDate(dateKey) : '-';
        }

        function getSummaryExportHeaders() {
            return ['Period', 'Trips', 'Completed', 'Ongoing', 'Cancelled', 'Fuel (L)', 'Distance (km)', 'Vehicles Used', 'Offices Served', 'Most Used Vehicle'];
        }

        function getEmptyReportExportSheets(detailHeaders = null) {
            const safeDetailHeaders = detailHeaders || [
                'Batch ID', 'Tracking No.', 'Date', 'Time', 'Date Needed', 'Time Needed', 'Trip Day', 'Office', 'Requesting Officer',
                'Vehicle', 'Plate Number', 'Driver', 'Route', 'Priority', 'Status', 'Fuel', 'Odometer Start', 'Odometer End', 'Odometer Distance', 'Action'
            ];
            const summaryHeaders = getSummaryExportHeaders();
            return [
                { sheetName: 'Detailed Summary', writeMode: 'replace', headers: safeDetailHeaders, rows: [], values: [safeDetailHeaders] },
                { sheetName: 'Daily Summary', writeMode: 'replace', headers: summaryHeaders, rows: [], values: [summaryHeaders] },
                { sheetName: 'Weekly Summary', writeMode: 'replace', headers: summaryHeaders, rows: [], values: [summaryHeaders] },
                { sheetName: 'Monthly Summary', writeMode: 'replace', headers: summaryHeaders, rows: [], values: [summaryHeaders] },
                { sheetName: 'Chart Dashboard', writeMode: 'replace', headers: ['Vehicle Report Graph Dashboard'], rows: [], values: [['Vehicle Report Graph Dashboard'], ['No report data available. Export reports to populate graphs.']] },
                { sheetName: 'Daily Chart Data', writeMode: 'replace', headers: getSummaryChartHeaders(), rows: [], values: [getSummaryChartHeaders()] },
                { sheetName: 'Weekly Chart Data', writeMode: 'replace', headers: getSummaryChartHeaders(), rows: [], values: [getSummaryChartHeaders()] },
                { sheetName: 'Monthly Chart Data', writeMode: 'replace', headers: getSummaryChartHeaders(), rows: [], values: [getSummaryChartHeaders()] },
                { sheetName: 'Odometer Chart Data', writeMode: 'replace', headers: ['Trip', 'Date Needed', 'Vehicle', 'Plate Number', 'Odometer Start', 'Odometer End', 'Odometer Distance'], rows: [], values: [['Trip', 'Date Needed', 'Vehicle', 'Plate Number', 'Odometer Start', 'Odometer End', 'Odometer Distance']] }
            ];
        }

        function convertExportDetailRowsForAggregation(rows) {
            return (Array.isArray(rows) ? rows : []).map(row => {
                const dateKey = normalizeExportDateKey(row?.['Date Needed'] || row?.['Date'] || '');
                const status = String(row?.Status || '').trim();
                const vehicleName = String(row?.Vehicle || '').trim();
                const plateNo = String(row?.['Plate Number'] || '').trim();
                const vehicleDisplay = vehicleName && vehicleName !== '-'
                    ? vehicleName + (plateNo && plateNo !== '-' ? ' (' + plateNo + ')' : '')
                    : '-';
                return {
                    dateKey,
                    dateLabel: formatExportDateLabel(dateKey),
                    status,
                    fuelLiters: Number(row?.Fuel || 0) || 0,
                    distanceKm: Number(row?.['Odometer Distance'] || 0) || 0,
                    vehicleDisplay,
                    office: String(row?.Office || row?.['Requesting Office'] || '').trim() || '-'
                };
            }).filter(row => row.dateKey);
        }

        function buildSummaryExportSheet(sheetName, summaryRows) {
            const headers = getSummaryExportHeaders();
            const rows = (Array.isArray(summaryRows) ? summaryRows : []).map(row => ({
                'Period': row.periodLabel,
                'Trips': Number(row.trips || 0),
                'Completed': Number(row.completed || 0),
                'Ongoing': Number(row.ongoing || 0),
                'Cancelled': Number(row.cancelled || 0),
                'Fuel (L)': roundForExport(row.fuelLiters, 1) || 0,
                'Distance (km)': roundForExport(row.distanceKm, 1) || 0,
                'Vehicles Used': Number(row.vehiclesUsed || 0),
                'Offices Served': Number(row.officesServed || 0),
                'Most Used Vehicle': row.mostUsedVehicle || '-'
            }));
            return {
                sheetName,
                writeMode: 'replace',
                headers,
                rows,
                values: [headers, ...rows.map(row => headers.map(header => row[header] ?? ''))]
            };
        }


        function getSummaryChartHeaders() {
            return ['Period', 'Trips', 'Completed', 'Ongoing', 'Cancelled', 'Fuel (L)', 'Distance (km)', 'Vehicles Used', 'Offices Served'];
        }

        function buildSummaryChartDataSheet(sheetName, summaryRows) {
            const headers = getSummaryChartHeaders();
            const rows = (Array.isArray(summaryRows) ? summaryRows : [])
                .slice()
                .sort((a, b) => String(a.sortKey || a.periodLabel || '').localeCompare(String(b.sortKey || b.periodLabel || '')))
                .map(row => [
                    row.periodLabel || '-',
                    Number(row.trips || 0),
                    Number(row.completed || 0),
                    Number(row.ongoing || 0),
                    Number(row.cancelled || 0),
                    roundForExport(row.fuelLiters, 1) || 0,
                    roundForExport(row.distanceKm, 1) || 0,
                    Number(row.vehiclesUsed || 0),
                    Number(row.officesServed || 0)
                ]);
            return {
                sheetName,
                writeMode: 'replace',
                headers,
                rows: rows.map(row => Object.fromEntries(headers.map((header, index) => [header, row[index]]))),
                values: [headers, ...rows]
            };
        }

        function buildOdometerChartDataSheet(detailRows) {
            const headers = ['Trip', 'Date Needed', 'Vehicle', 'Plate Number', 'Odometer Start', 'Odometer End', 'Odometer Distance'];
            const rows = (Array.isArray(detailRows) ? detailRows : [])
                .filter(row => row && (row.odometerStart !== '' || row.odometerEnd !== '' || Number(row.distanceKm || 0) > 0))
                .slice()
                .sort((a, b) => String(a.dateNeededKey || a.dateKey || '').localeCompare(String(b.dateNeededKey || b.dateKey || '')))
                .map(row => [
                    row.trackingNumber || row.route || 'Trip',
                    row.dateNeededLabel || row.dateLabel || row.dateNeededKey || row.dateKey || '',
                    row.vehicle || '-',
                    row.plateNo || '-',
                    row.odometerStart === '' ? '' : Number(row.odometerStart || 0),
                    row.odometerEnd === '' ? '' : Number(row.odometerEnd || 0),
                    roundForExport(row.distanceKm, 1) || 0
                ]);
            return {
                sheetName: 'Odometer Chart Data',
                writeMode: 'replace',
                headers,
                rows: rows.map(row => Object.fromEntries(headers.map((header, index) => [header, row[index]]))),
                values: [headers, ...rows]
            };
        }

        function makeSparklineFormula(sheetName, rangeA1, chartType = 'column') {
            return `=IFERROR(SPARKLINE('${sheetName}'!${rangeA1},{"charttype","${chartType}"}),"")`;
        }

        function makeGoogleChartFormula(sheetName, labelRange, valueRange, title) {
            return `=IFERROR(IMAGE("https://quickchart.io/chart?c="&ENCODEURL("{type:'bar',data:{labels:"&SUBSTITUTE(TO_TEXT('${sheetName}'!${labelRange}),CHAR(10),",")&",datasets:[{label:'${title}',data:"&SUBSTITUTE(TO_TEXT('${sheetName}'!${valueRange}),CHAR(10),",")&"}]},options:{plugins:{legend:{display:false}},title:{display:true,text:'${title}'}}}")),"")`;
        }

        function buildReportChartDashboardSheet(dailyRows, weeklyRows, monthlyRows, detailRows) {
            const safeDailyRows = Array.isArray(dailyRows) ? dailyRows : [];
            const safeWeeklyRows = Array.isArray(weeklyRows) ? weeklyRows : [];
            const safeMonthlyRows = Array.isArray(monthlyRows) ? monthlyRows : [];
            const odometerRows = (Array.isArray(detailRows) ? detailRows : []).filter(row => row && (row.odometerStart !== '' || row.odometerEnd !== '' || Number(row.distanceKm || 0) > 0));
            const today = new Date().toLocaleString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
            const maxDailyTrips = Math.max(1, ...safeDailyRows.map(row => Number(row.trips || 0)));
            const maxWeeklyTrips = Math.max(1, ...safeWeeklyRows.map(row => Number(row.trips || 0)));
            const maxMonthlyTrips = Math.max(1, ...safeMonthlyRows.map(row => Number(row.trips || 0)));
            const maxOdometerDistance = Math.max(1, ...odometerRows.map(row => Number(row.distanceKm || 0)));
            const dailyEnd = Math.max(2, safeDailyRows.length + 1);
            const weeklyEnd = Math.max(2, safeWeeklyRows.length + 1);
            const monthlyEnd = Math.max(2, safeMonthlyRows.length + 1);
            const odoEnd = Math.max(2, odometerRows.length + 1);

            const rows = [
                ['Vehicle Report Graph Dashboard'],
                ['Generated', today],
                ['How to use', 'Excel shows formula-based bar graphs. Google Sheets also receives SPARKLINE cells and chart data tabs for daily, weekly, monthly, and odometer visuals.'],
                [],
                ['Daily Trips Graph', 'Sparkline', makeSparklineFormula('Daily Chart Data', `B2:B${dailyEnd}`), 'Max Trips', maxDailyTrips],
                ['Period', 'Trips', 'Completed', 'Fuel (L)', 'Distance (km)', 'Graph'],
                ...safeDailyRows.slice().sort((a, b) => String(a.sortKey || '').localeCompare(String(b.sortKey || ''))).map((row, index) => [
                    row.periodLabel || '-',
                    Number(row.trips || 0),
                    Number(row.completed || 0),
                    roundForExport(row.fuelLiters, 1) || 0,
                    roundForExport(row.distanceKm, 1) || 0,
                    `=REPT("█",IFERROR(ROUND(B${7 + index}/$E$5*24,0),0))`
                ]),
                [],
                ['Weekly Trips Graph', 'Sparkline', makeSparklineFormula('Weekly Chart Data', `B2:B${weeklyEnd}`), 'Max Trips', maxWeeklyTrips],
                ['Period', 'Trips', 'Completed', 'Fuel (L)', 'Distance (km)', 'Graph'],
                ...safeWeeklyRows.slice().sort((a, b) => String(a.sortKey || '').localeCompare(String(b.sortKey || ''))).map((row, index) => {
                    const base = 9 + safeDailyRows.length + 2;
                    return [row.periodLabel || '-', Number(row.trips || 0), Number(row.completed || 0), roundForExport(row.fuelLiters, 1) || 0, roundForExport(row.distanceKm, 1) || 0, `=REPT("█",IFERROR(ROUND(B${base + index}/$E$${base - 2}*24,0),0))`];
                }),
                [],
                ['Monthly Trips Graph', 'Sparkline', makeSparklineFormula('Monthly Chart Data', `B2:B${monthlyEnd}`), 'Max Trips', maxMonthlyTrips],
                ['Period', 'Trips', 'Completed', 'Fuel (L)', 'Distance (km)', 'Graph'],
                ...safeMonthlyRows.slice().sort((a, b) => String(a.sortKey || '').localeCompare(String(b.sortKey || ''))).map((row, index) => {
                    const base = 9 + safeDailyRows.length + 2 + safeWeeklyRows.length + 2;
                    return [row.periodLabel || '-', Number(row.trips || 0), Number(row.completed || 0), roundForExport(row.fuelLiters, 1) || 0, roundForExport(row.distanceKm, 1) || 0, `=REPT("█",IFERROR(ROUND(B${base + index}/$E$${base - 2}*24,0),0))`];
                }),
                [],
                ['Odometer Distance Graph', 'Sparkline', makeSparklineFormula('Odometer Chart Data', `G2:G${odoEnd}`), 'Max Distance', maxOdometerDistance],
                ['Trip', 'Vehicle', 'Start', 'End', 'Distance (km)', 'Graph'],
                ...odometerRows.slice().sort((a, b) => String(a.dateNeededKey || a.dateKey || '').localeCompare(String(b.dateNeededKey || b.dateKey || ''))).map((row, index) => {
                    const base = 9 + safeDailyRows.length + 2 + safeWeeklyRows.length + 2 + safeMonthlyRows.length + 2;
                    return [row.trackingNumber || '-', row.vehicleDisplay || row.vehicle || '-', row.odometerStart === '' ? '' : Number(row.odometerStart || 0), row.odometerEnd === '' ? '' : Number(row.odometerEnd || 0), roundForExport(row.distanceKm, 1) || 0, `=REPT("█",IFERROR(ROUND(E${base + index}/$E$${base - 2}*24,0),0))`];
                })
            ];

            return {
                sheetName: 'Chart Dashboard',
                writeMode: 'replace',
                headers: rows[0],
                rows: [],
                values: rows
            };
        }

        function buildReportChartSheets(reportData) {
            const dailyRows = reportData?.dailySummaryRows || [];
            const weeklyRows = reportData?.weeklySummaryRows || [];
            const monthlyRows = reportData?.monthlySummaryRows || [];
            const detailRows = reportData?.detailRows || [];
            return [
                buildReportChartDashboardSheet(dailyRows, weeklyRows, monthlyRows, detailRows),
                buildSummaryChartDataSheet('Daily Chart Data', dailyRows),
                buildSummaryChartDataSheet('Weekly Chart Data', weeklyRows),
                buildSummaryChartDataSheet('Monthly Chart Data', monthlyRows),
                buildOdometerChartDataSheet(detailRows),
                buildGoogleSheetsChartSetupSheet()
            ];
        }

        function getGoogleSheetsChartSpecs() {
            return [
                { sheetName: 'Chart Dashboard', chartTitle: 'Daily Trips', sourceSheetName: 'Daily Chart Data', labelColumn: 'A', valueColumn: 'B', chartType: 'COLUMN', anchorRow: 2, anchorColumn: 8, width: 640, height: 360 },
                { sheetName: 'Chart Dashboard', chartTitle: 'Weekly Trips', sourceSheetName: 'Weekly Chart Data', labelColumn: 'A', valueColumn: 'B', chartType: 'COLUMN', anchorRow: 20, anchorColumn: 8, width: 640, height: 360 },
                { sheetName: 'Chart Dashboard', chartTitle: 'Monthly Trips', sourceSheetName: 'Monthly Chart Data', labelColumn: 'A', valueColumn: 'B', chartType: 'COLUMN', anchorRow: 38, anchorColumn: 8, width: 640, height: 360 },
                { sheetName: 'Chart Dashboard', chartTitle: 'Odometer Distance', sourceSheetName: 'Odometer Chart Data', labelColumn: 'A', valueColumn: 'G', chartType: 'LINE', anchorRow: 56, anchorColumn: 8, width: 640, height: 360 }
            ];
        }

        function buildGoogleSheetsChartSetupSheet() {
            const specs = getGoogleSheetsChartSpecs();
            const headers = ['Chart Title', 'Dashboard Sheet', 'Source Sheet', 'Label Column', 'Value Column', 'Chart Type', 'Anchor Row', 'Anchor Column', 'Width', 'Height'];
            const rows = specs.map(spec => ({
                'Chart Title': spec.chartTitle,
                'Dashboard Sheet': spec.sheetName,
                'Source Sheet': spec.sourceSheetName,
                'Label Column': spec.labelColumn,
                'Value Column': spec.valueColumn,
                'Chart Type': spec.chartType,
                'Anchor Row': spec.anchorRow,
                'Anchor Column': spec.anchorColumn,
                'Width': spec.width,
                'Height': spec.height
            }));
            return {
                sheetName: 'Apps Script Chart Setup',
                writeMode: 'replace',
                headers,
                rows,
                values: [
                    ['Native Google Sheets Chart Setup'],
                    ['Purpose', 'This sheet is generated for Apps Script backends that can build real native charts after the data tabs are written.'],
                    ['Required action', 'Backend should read chartSpecs from the export payload or this table and rebuild charts on the Chart Dashboard sheet.'],
                    [],
                    headers,
                    ...rows.map(row => headers.map(header => row[header] ?? ''))
                ]
            };
        }

        function buildHistoricalGoogleSheetsExportData(currentReportData) {
            // Live report mirror: the Google Sheets report tabs should match the current visible report.
            // Old deleted/archived rows are kept in Deleted Export Rows / Audit Log for accountability,
            // but they are no longer merged back into the live Detailed Summary report.
            const currentRows = currentReportData?.sheets?.[0]?.rows || [];
            const liveRows = [...currentRows].sort(compareExportRows);
            const detailHeaders = currentReportData?.sheets?.[0]?.headers || getEmptyReportExportSheets()[0].headers;
            const toValues = (headers, rows) => [headers, ...rows.map(row => headers.map(header => row[header] ?? ''))];
            const aggregateRows = convertExportDetailRowsForAggregation(liveRows);
            const auditSheet = (currentReportData?.sheets || []).find(sheet => sheet.sheetName === 'Audit Log') || getAuditExportSheet();

            return {
                rows: liveRows,
                sheets: [
                    {
                        sheetName: 'Detailed Summary',
                        writeMode: 'replace',
                        headers: detailHeaders,
                        rows: liveRows,
                        values: toValues(detailHeaders, liveRows)
                    },
                    buildSummaryExportSheet('Daily Summary', aggregateReportRows(aggregateRows, 'daily')),
                    buildSummaryExportSheet('Weekly Summary', aggregateReportRows(aggregateRows, 'weekly')),
                    buildSummaryExportSheet('Monthly Summary', aggregateReportRows(aggregateRows, 'monthly')),
                    ...buildReportChartSheets({
                        dailySummaryRows: aggregateReportRows(aggregateRows, 'daily'),
                        weeklySummaryRows: aggregateReportRows(aggregateRows, 'weekly'),
                        monthlySummaryRows: aggregateReportRows(aggregateRows, 'monthly'),
                        detailRows: aggregateRows
                    }),
                    auditSheet
                ]
            };
        }

        function normalizeTimeFieldOrNow(field) {
            if (!field) return getCurrentTimeValue();
            const normalized = normalizeTimeValue(field.value);
            const safeValue = normalized || getCurrentTimeValue();
            field.value = formatTimeSafe(safeValue);
            return safeValue;
        }

        function normalizeTimeValue(value) {
            const raw = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
            if (!raw) return '';
            if (/\s(?:to|-)\s/i.test(raw)) {
                const firstPart = raw.split(/\s*(?:to|-)\s*/i)[0];
                return normalizeTimeValue(firstPart);
            }

            const twentyFourHourMatch = raw.match(/^(\d{1,2}):(\d{2})$/);
            if (twentyFourHourMatch) {
                const hour = Number(twentyFourHourMatch[1]);
                const minute = Number(twentyFourHourMatch[2]);
                if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
                    return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
                }
            }

            const twelveHourMatch = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*([AaPp]\.?[Mm]\.?)$/);
            if (twelveHourMatch) {
                let hour = Number(twelveHourMatch[1]);
                const minute = Number(twelveHourMatch[2] || '0');
                const meridiem = twelveHourMatch[3].toLowerCase().replace(/\./g, '');
                if (hour >= 1 && hour <= 12 && minute >= 0 && minute <= 59) {
                    if (meridiem === 'pm' && hour !== 12) hour += 12;
                    if (meridiem === 'am' && hour === 12) hour = 0;
                    return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
                }
            }

            const parsed = new Date(raw);
            if (!Number.isNaN(parsed.getTime())) {
                return String(parsed.getHours()).padStart(2, '0') + ':' + String(parsed.getMinutes()).padStart(2, '0');
            }

            return '';
        }

        function ensureRequestDateTime(force = false) {
            const dateInput = document.getElementById('requestDate');
            const timeInput = document.getElementById('requestTime');
            const timeNeededInput = document.getElementById('timeNeeded');
            const now = new Date();
            if (dateInput && (force || !dateInput.value)) {
                dateInput.value = formatDateInputValue(now);
            }
            if (timeInput && (force || !timeInput.value)) {
                timeInput.value = formatTimeSafe(formatTimeInputValue(now));
            }
            if (timeNeededInput && (force || !timeNeededInput.value)) {
                const start = formatTimeInputValue(now);
                timeNeededInput.value = formatTimeNeededRange(start, 1);
            }
        }

        const STORAGE_KEY = 'lgu_vehicle_scheduling_state_v1';
        const GOOGLE_EXPORT_URL_KEY = 'lgu_vehicle_google_export_url';
        const GOOGLE_EXPORT_SPREADSHEET_ID_KEY = 'lgu_vehicle_google_export_spreadsheet_id';
        const DEFAULT_TARGET_SPREADSHEET_ID = '1U0pJaxiivpoDvINXvEmEvCJsSkGlE_XjsD8HpqynI9s';
        const GOOGLE_EXPORT_BATCH_STATE_KEY = 'lgu_vehicle_google_export_batch_state';
        const GOOGLE_EXPORT_LAST_BATCH_ID_KEY = 'lgu_vehicle_google_export_last_batch_id';
        const GOOGLE_EXPORT_ARCHIVE_KEY = 'lgu_vehicle_google_export_archive_v1';
        const BACKUP_ARCHIVE_KEY = 'lgu_vehicle_backup_archive_v1';
        const LOCAL_MUTATION_STAMP_KEY = 'lgu_vehicle_local_mutation_stamp_v1';
        const BACKUP_RETENTION_LIMITS = Object.freeze({ manual: 25, daily: 30, monthly: 12, yearly: 5, safety: 10 });
        const SHARED_APP_URL = 'https://script.google.com/macros/s/AKfycbymrQAqS8C9c3hThcxd_NInG6WORc2xir1swI3QJR0PPUK2naU1trgHAEwJYK6EQqH-/exec';
        const APP_RELEASE_VERSION = '2026-04-30-confirmed-script-native-charts';
        const FORCE_LATEST_SHARED_APP_URL = false;
        const FORCE_DEFAULT_SPREADSHEET_ID = false;
        const GOOGLE_DRIVE_FOLDER_URL = 'https://drive.google.com/drive/folders/1jg1T-PHtvetWl6wB5l5e4_d6mRPol08N?usp=drive_link';
        const ADMIN_PIN_KEY = 'lgu_vehicle_admin_pin_hash'; // Updated key name
        const ADMIN_SESSION_KEY = 'lgu_vehicle_admin_authenticated';
        const SHARED_REFRESH_INTERVAL_MS = 10000;
        let lastRemoteStateHash = '';

        const RECORD_LEVEL_SYNC_ENABLED = true;
        const RECORD_LEVEL_REFRESH_INTERVAL_MS = 30000;
        const RECORD_LEVEL_BATCH_SIZE = 50;
        const RECORD_TABLES = {
            requests: 'Requests',
            schedules: 'Schedules',
            dispatchLogs: 'Dispatch Logs',
            vehicles: 'Vehicles',
            drivers: 'Drivers',
            notifications: 'Notifications',
            auditLogs: 'Audit Log',
            deletedExportRows: 'Deleted Export Rows',
            deletedAuditLogs: 'Deleted Audit Logs'
        };
        let recordSyncQueue = [];
        let recordSyncTimer = null;
        let recordSyncInProgress = false;
        let lastRecordLevelSyncAt = '';
        let fullSnapshotTimer = null;
        let refreshSharedStateInProgress = false;
        let recordLevelBackendAvailable = false;

        function normalizeDriverRecord(driver) {
            const name = cleanInput(driver);
            return {
                id: name,
                name,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            };
        }

        function cloneForRecordSync(record) {
            const cloned = typeof structuredClone === 'function'
                ? structuredClone(record || {})
                : JSON.parse(JSON.stringify(record || {}));
            return deepSanitize(cloned);
        }

        function markLocalMutationQueued() {
            try { localStorage.setItem(LOCAL_MUTATION_STAMP_KEY, new Date().toISOString()); } catch (err) { }
        }

        function shouldProtectLocalChanges() {
            try {
                const stamp = localStorage.getItem(LOCAL_MUTATION_STAMP_KEY);
                if (!stamp) return hasPendingRecordSync();
                const ageMs = Date.now() - new Date(stamp).getTime();
                return hasPendingRecordSync() || (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 24 * 60 * 60 * 1000);
            } catch (err) {
                return hasPendingRecordSync();
            }
        }

        function queueRecordUpsert(table, record) {
            if (!RECORD_LEVEL_SYNC_ENABLED || !table || !record) return;
            const safeRecord = cloneForRecordSync(record);
            if (!safeRecord.id) return;
            safeRecord.updatedAt = new Date().toISOString();
            recordSyncQueue.push({ type: 'upsert', table, record: safeRecord });
            markLocalMutationQueued();
            scheduleRecordSyncFlush();
        }

        function queueRecordDelete(table, id) {
            if (!RECORD_LEVEL_SYNC_ENABLED || !table || !id) return;
            recordSyncQueue.push({ type: 'delete', table, id: String(id) });
            markLocalMutationQueued();
            scheduleRecordSyncFlush();
        }

        function scheduleRecordSyncFlush(delay = 650) {
            clearTimeout(recordSyncTimer);
            recordSyncTimer = setTimeout(flushRecordSyncQueue, delay);
        }

        function compactRecordMutations(mutations) {
            const compacted = new Map();
            (Array.isArray(mutations) ? mutations : []).forEach(mutation => {
                const table = mutation.table || '';
                const id = mutation.type === 'delete' ? mutation.id : mutation.record?.id;
                if (!table || !id) return;
                compacted.set(`${table}::${id}`, mutation);
            });
            return Array.from(compacted.values());
        }

        async function flushRecordSyncQueue() {
            if (recordSyncInProgress || !recordSyncQueue.length) return false;
            recordSyncInProgress = true;
            const batch = compactRecordMutations(recordSyncQueue.splice(0, RECORD_LEVEL_BATCH_SIZE));

            try {
                setSyncStatus(`Saving ${batch.length} record update(s)…`, 'working');
                await gsPromise('batchMutateRecords', {
                    spreadsheetId: getTargetSpreadsheetId(),
                    mutations: batch
                });
                lastRecordLevelSyncAt = new Date().toISOString();
                lastSyncStamp = formatClockTime(new Date());
                if (!recordSyncQueue.length) {
                    try { localStorage.removeItem(LOCAL_MUTATION_STAMP_KEY); } catch (err) { }
                }
                setSyncStatus(`Record-level sync completed at ${lastSyncStamp}.`, 'success');
                return true;
            } catch (err) {
                recordSyncQueue = batch.concat(recordSyncQueue);
                setSyncStatus('Record-level sync is retrying. Local changes are preserved.', 'danger');
                return false;
            } finally {
                recordSyncInProgress = false;
                if (recordSyncQueue.length) scheduleRecordSyncFlush(1500);
            }
        }

        function buildAllRecordMutationsFromState() {
            const mutations = [];

            state.requests.forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.requests, record: cloneForRecordSync(record) }));
            state.schedules.forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.schedules, record: cloneForRecordSync(record) }));
            state.dispatchLogs.forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.dispatchLogs, record: cloneForRecordSync(record) }));
            state.vehicles.forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.vehicles, record: cloneForRecordSync(record) }));
            state.drivers.forEach(driver => {
                const record = typeof driver === 'object' ? driver : normalizeDriverRecord(driver);
                mutations.push({ type: 'upsert', table: RECORD_TABLES.drivers, record });
            });
            state.notifications.forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.notifications, record: cloneForRecordSync(record) }));
            (state.auditLogs || []).forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.auditLogs, record: cloneForRecordSync(record) }));
            (state.deletedExportRows || []).forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.deletedExportRows, record: cloneForRecordSync(record) }));
            (state.deletedAuditLogs || []).forEach(record => mutations.push({ type: 'upsert', table: RECORD_TABLES.deletedAuditLogs, record: cloneForRecordSync(record) }));

            return compactRecordMutations(mutations);
        }

        async function syncAllRecordsToBackend(reason = 'migration') {
            const mutations = buildAllRecordMutationsFromState();
            if (!mutations.length) return true;

            for (let i = 0; i < mutations.length; i += RECORD_LEVEL_BATCH_SIZE) {
                const batch = mutations.slice(i, i + RECORD_LEVEL_BATCH_SIZE);
                await gsPromise('batchMutateRecords', {
                    spreadsheetId: getTargetSpreadsheetId(),
                    reason,
                    mutations: batch
                });
            }

            lastRecordLevelSyncAt = new Date().toISOString();
            return true;
        }

        function hasRecordLevelData(tables) {
            return !!tables && Object.values(tables).some(rows => Array.isArray(rows) && rows.length);
        }

        function hasPendingRecordSync() {
            return recordSyncInProgress || recordSyncQueue.length > 0;
        }

        function markRecordLevelBackendAvailable() {
            recordLevelBackendAvailable = true;
        }

        function getStatePayloadHash(payload) {
            const normalized = normalizeStatePayload(payload || {});
            // Ignore volatile metadata so refresh checks do not redraw the app when only timestamps changed.
            normalized._meta = {};
            return JSON.stringify(normalized);
        }

        function buildStatePayloadFromRecordLevelTables(tables) {
            const safeTables = tables || {};
            return {
                requests: Array.isArray(safeTables['Requests']) ? safeTables['Requests'] : [],
                schedules: Array.isArray(safeTables['Schedules']) ? safeTables['Schedules'] : [],
                dispatchLogs: Array.isArray(safeTables['Dispatch Logs']) ? safeTables['Dispatch Logs'] : [],
                vehicles: Array.isArray(safeTables['Vehicles']) ? safeTables['Vehicles'] : [],
                drivers: Array.isArray(safeTables['Drivers'])
                    ? safeTables['Drivers'].map(driver => cleanInput(driver.name || driver.id || driver)).filter(Boolean)
                    : [],
                notifications: Array.isArray(safeTables['Notifications']) ? safeTables['Notifications'] : [],
                auditLogs: Array.isArray(safeTables['Audit Log']) ? safeTables['Audit Log'] : [],
                deletedExportRows: Array.isArray(safeTables['Deleted Export Rows']) ? safeTables['Deleted Export Rows'] : (Array.isArray(state.deletedExportRows) ? state.deletedExportRows : []),
                deletedAuditLogs: Array.isArray(safeTables['Deleted Audit Logs']) ? safeTables['Deleted Audit Logs'] : (Array.isArray(state.deletedAuditLogs) ? state.deletedAuditLogs : []),
                _meta: {}
            };
        }

        function getRequestStatusForScheduleStatus(status) {
            const normalizedStatus = getNormalizedScheduleStatus(status);
            if (normalizedStatus === 'Completed') return 'Completed';
            if (normalizedStatus === 'Cancelled') return 'Cancelled';
            return 'Scheduled';
        }

        function getRecordUpdateTime(record) {
            if (!record || typeof record !== 'object') return 0;
            const updated = new Date(record.updatedAt || record.createdAt || 0).getTime();
            return Number.isFinite(updated) ? updated : 0;
        }

        function mergeRecordArraysByLatest(remoteRows, localRows, tableName) {
            const merged = new Map();
            (Array.isArray(remoteRows) ? remoteRows : []).forEach(record => {
                if (!record || !record.id) return;
                merged.set(String(record.id), record);
            });

            (Array.isArray(localRows) ? localRows : []).forEach(localRecord => {
                if (!localRecord || !localRecord.id) return;
                const id = String(localRecord.id);
                const remoteRecord = merged.get(id);
                const localIsNewer = !remoteRecord || getRecordUpdateTime(localRecord) > getRecordUpdateTime(remoteRecord);
                if (localIsNewer && shouldProtectLocalChanges()) {
                    merged.set(id, localRecord);
                    // Retry saving the newer local row. This protects approvals/schedules made
                    // during a slow or failed sync from being overwritten after reload.
                    if (tableName) queueRecordUpsert(tableName, localRecord);
                }
            });

            return Array.from(merged.values());
        }

        function repairScheduledRequestStatuses(queueChanges = false) {
            const scheduleByRequestId = new Map();
            state.schedules.forEach(schedule => {
                if (!schedule || !schedule.requestId) return;
                const existing = scheduleByRequestId.get(schedule.requestId);
                if (!existing || new Date(schedule.updatedAt || schedule.createdAt || 0) > new Date(existing.updatedAt || existing.createdAt || 0)) {
                    scheduleByRequestId.set(schedule.requestId, schedule);
                }
            });

            state.requests.forEach(request => {
                if (!request || !request.id) return;
                const schedule = scheduleByRequestId.get(request.id);
                if (!schedule) return;
                const fixedStatus = getRequestStatusForScheduleStatus(schedule.status);
                if (request.status !== fixedStatus) {
                    request.status = fixedStatus;
                    if (fixedStatus === 'Scheduled' && !request.adminRemarks) {
                        request.adminRemarks = 'Approved and scheduled.';
                    }
                    request.updatedAt = new Date().toISOString();
                    if (queueChanges) queueRecordUpsert(RECORD_TABLES.requests, request);
                }
            });
        }

        function applyRecordLevelTables(tables) {
            const currentRole = state.currentRole;
            const payload = buildStatePayloadFromRecordLevelTables(tables);

            const mergedRequests = mergeRecordArraysByLatest(payload.requests, state.requests, RECORD_TABLES.requests);
            const mergedSchedules = mergeRecordArraysByLatest(payload.schedules, state.schedules, RECORD_TABLES.schedules);
            const mergedDispatchLogs = mergeRecordArraysByLatest(payload.dispatchLogs, state.dispatchLogs, RECORD_TABLES.dispatchLogs);
            const mergedVehicles = mergeRecordArraysByLatest(payload.vehicles, state.vehicles, RECORD_TABLES.vehicles);
            const mergedNotifications = mergeRecordArraysByLatest(payload.notifications, state.notifications, RECORD_TABLES.notifications);
            const mergedAuditLogs = mergeRecordArraysByLatest(payload.auditLogs, state.auditLogs, RECORD_TABLES.auditLogs);
            const mergedDeletedExportRows = mergeRecordArraysByLatest(payload.deletedExportRows, state.deletedExportRows, RECORD_TABLES.deletedExportRows);
            const mergedDeletedAuditLogs = mergeRecordArraysByLatest(payload.deletedAuditLogs, state.deletedAuditLogs, RECORD_TABLES.deletedAuditLogs);

            state.requests = mergedRequests;
            state.schedules = mergedSchedules;
            state.dispatchLogs = mergedDispatchLogs;
            state.vehicles = mergedVehicles;
            state.drivers = payload.drivers;
            state.notifications = mergedNotifications;
            state.auditLogs = mergedAuditLogs;
            state.deletedExportRows = mergedDeletedExportRows;
            state.deletedAuditLogs = mergedDeletedAuditLogs;
            state.currentRole = currentRole === 'admin' ? 'admin' : 'secondary';
            seedDefaults();
            repairScheduledRequestStatuses(true);

            const snapshot = snapshotStatePayload();
            localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
            lastRemoteStateHash = getStatePayloadHash(snapshot);
        }

        async function loadRecordLevelState() {
            const result = await gsPromise('getAllRecords', {
                spreadsheetId: getTargetSpreadsheetId()
            });

            if (result && hasRecordLevelData(result.tables)) {
                markRecordLevelBackendAvailable();
                applyRecordLevelTables(result.tables);
                return true;
            }

            return false;
        }

        async function refreshRecordLevelState(manual = false) {
            if (syncInProgress || recordSyncInProgress) return false;

            try {
                await flushRecordSyncQueue();

                // If a write failed and stayed in the queue, do not load older Sheets data over
                // the user's just-approved/scheduled local changes. This prevents requests from
                // returning to the Approval Queue after a slow or failed sync.
                if (hasPendingRecordSync()) {
                    if (manual) setSyncStatus('Local changes are still saving. Please wait for sync to finish, then refresh again.', 'working');
                    return false;
                }

                const result = await gsPromise('getAllRecords', {
                    spreadsheetId: getTargetSpreadsheetId()
                });

                if (!result || !result.tables || !hasRecordLevelData(result.tables)) {
                    return false;
                }

                markRecordLevelBackendAvailable();
                const newHash = getStatePayloadHash(buildStatePayloadFromRecordLevelTables(result.tables));

                if (newHash !== lastRemoteStateHash) {
                    applyRecordLevelTables(result.tables);
                    renderAll();
                    setSyncStatus(manual ? 'Record-level team data refreshed.' : 'New team updates loaded.', 'success');
                    return true;
                }

                if (manual) {
                    setSyncStatus(lastSyncStamp ? `Already up to date. Last successful sync was at ${lastSyncStamp}.` : 'Already up to date.', 'success');
                }

                return false;
            } catch (err) {
                if (manual) setSyncStatus('Record-level refresh failed. Showing latest local data.', 'danger');
                return false;
            }
        }

        function scheduleFullStateSnapshot(delay = 300000) {
            // Disabled in the Firebase-primary build to prevent background Apps Script calls.
            // Google Sheets export and Drive backup buttons still work when clicked manually.
            return;
        }



        function sanitizeStoredString(value) {
            return String(value == null ? '' : value).replace(/[<>]/g, '');
        }

        function cleanInput(value) {
            return sanitizeStoredString(value).trim();
        }

        function escapeHtml(value) {
            return String(value == null ? '' : value)
                .replace(/&/g, '&amp;')
                .replace(/"/g, '&quot;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
        }

        function escapeAttr(value) {
            return escapeHtml(value).replace(/'/g, '&#39;');
        }

        function safeText(value, fallback = '-') {
            const raw = String(value == null ? '' : value).trim();
            return escapeHtml(raw || fallback);
        }


        function findVehicleDuplicate(vehicleName, plateNo) {
            const normalizedName = cleanInput(vehicleName).toLowerCase();
            const normalizedPlate = cleanInput(plateNo).toUpperCase();
            return state.vehicles.find(vehicle => {
                const existingName = cleanInput(vehicle.name || '').toLowerCase();
                const existingPlate = cleanInput(vehicle.plateNo || '').toUpperCase();
                return (normalizedName && existingName === normalizedName) || (normalizedPlate && existingPlate === normalizedPlate);
            }) || null;
        }

        function hasDriverDuplicate(driverName) {
            const normalizedDriver = cleanInput(driverName).toLowerCase();
            return !!normalizedDriver && state.drivers.some(driver => cleanInput(driver).toLowerCase() === normalizedDriver);
        }

        function deepSanitize(value) {
            if (Array.isArray(value)) return value.map(item => deepSanitize(item));
            if (value && typeof value === 'object') {
                return Object.fromEntries(Object.entries(value).map(([key, entryValue]) => [key, deepSanitize(entryValue)]));
            }
            if (typeof value === 'string') return sanitizeStoredString(value);
            return value;
        }

        function snapshotStatePayload() {
            const payload = {
                requests: state.requests,
                schedules: state.schedules,
                dispatchLogs: state.dispatchLogs,
                vehicles: state.vehicles,
                drivers: state.drivers,
                notifications: state.notifications,
                auditLogs: state.auditLogs,
                deletedExportRows: state.deletedExportRows,
                deletedAuditLogs: state.deletedAuditLogs,
                _meta: { updatedAt: new Date().toISOString() }
            };
            const cloned = typeof structuredClone === 'function'
                ? structuredClone(payload)
                : JSON.parse(JSON.stringify(payload));
            return deepSanitize(cloned);
        }

        function normalizeStatePayload(payload) {
            const source = deepSanitize(payload || {});
            return {
                requests: Array.isArray(source.requests) ? source.requests : [],
                schedules: Array.isArray(source.schedules) ? source.schedules.map(schedule => ({ ...schedule, status: schedule && schedule.status === 'Approved' ? 'Ongoing' : (schedule?.status || 'Ongoing') })) : [],
                dispatchLogs: Array.isArray(source.dispatchLogs) ? source.dispatchLogs : [],
                vehicles: Array.isArray(source.vehicles) ? source.vehicles : [],
                drivers: Array.isArray(source.drivers) ? source.drivers : [],
                notifications: Array.isArray(source.notifications) ? source.notifications : [],
                auditLogs: Array.isArray(source.auditLogs) ? source.auditLogs : [],
                deletedExportRows: Array.isArray(source.deletedExportRows) ? source.deletedExportRows : [],
                deletedAuditLogs: Array.isArray(source.deletedAuditLogs) ? source.deletedAuditLogs : [],
                _meta: source._meta && typeof source._meta === 'object' ? source._meta : {}
            };
        }

        function applyRemoteStatePayload(payload) {
            const normalized = normalizeStatePayload(payload);
            state.requests = normalized.requests;
            state.schedules = normalized.schedules;
            state.dispatchLogs = normalized.dispatchLogs;
            state.vehicles = normalized.vehicles;
            state.drivers = normalized.drivers;
            state.notifications = normalized.notifications;
            state.auditLogs = normalized.auditLogs;
            state.deletedExportRows = normalized.deletedExportRows;
            state.deletedAuditLogs = normalized.deletedAuditLogs;
            repairScheduledRequestStatuses(false);
            return normalized;
        }

        function getManilaDateKey(date = new Date()) {
            return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
        }

        function generateExportBatchId() {
            const todayKey = getManilaDateKey();
            let batchState = { date: todayKey, counter: 0 };
            try {
                const saved = JSON.parse(localStorage.getItem(GOOGLE_EXPORT_BATCH_STATE_KEY) || '{}');
                if (saved && saved.date === todayKey && Number.isFinite(Number(saved.counter))) {
                    batchState = { date: todayKey, counter: Number(saved.counter) };
                }
            } catch (err) {
                batchState = { date: todayKey, counter: 0 };
            }
            batchState.counter += 1;
            localStorage.setItem(GOOGLE_EXPORT_BATCH_STATE_KEY, JSON.stringify(batchState));
            const batchId = `${todayKey}-${String(batchState.counter).padStart(2, '0')}`;
            localStorage.setItem(GOOGLE_EXPORT_LAST_BATCH_ID_KEY, batchId);
            return batchId;
        }

        function getCurrentDisplayBatchId() {
            return localStorage.getItem(GOOGLE_EXPORT_LAST_BATCH_ID_KEY) || 'Pending Export';
        }

        function rememberLatestSharedBackendSettings() {
            try {
                // This build ships with the confirmed Apps Script URL and Spreadsheet ID.
                // It updates saved browser settings once when this release is opened.
                const savedRelease = localStorage.getItem('lgu_vehicle_app_release_version') || '';
                const shouldApplyBundledBackend = savedRelease !== APP_RELEASE_VERSION;

                if (shouldApplyBundledBackend && SHARED_APP_URL) {
                    localStorage.setItem(GOOGLE_EXPORT_URL_KEY, SHARED_APP_URL);
                } else if (!String(localStorage.getItem(GOOGLE_EXPORT_URL_KEY) || '').trim() && SHARED_APP_URL) {
                    localStorage.setItem(GOOGLE_EXPORT_URL_KEY, SHARED_APP_URL);
                }

                if (shouldApplyBundledBackend && DEFAULT_TARGET_SPREADSHEET_ID) {
                    localStorage.setItem(GOOGLE_EXPORT_SPREADSHEET_ID_KEY, DEFAULT_TARGET_SPREADSHEET_ID);
                } else if (!String(localStorage.getItem(GOOGLE_EXPORT_SPREADSHEET_ID_KEY) || '').trim() && DEFAULT_TARGET_SPREADSHEET_ID) {
                    localStorage.setItem(GOOGLE_EXPORT_SPREADSHEET_ID_KEY, DEFAULT_TARGET_SPREADSHEET_ID);
                }

                localStorage.setItem('lgu_vehicle_app_release_version', APP_RELEASE_VERSION);
            } catch (err) {
                // Browser storage may be unavailable in private mode. Constants still remain active.
            }
        }

        function getSharedAppUrl() {
            const savedUrl = String(localStorage.getItem(GOOGLE_EXPORT_URL_KEY) || '').trim();
            return savedUrl || SHARED_APP_URL;
        }

        function extractSpreadsheetId(value) {
            const match = String(value || '').trim().match(/[-\w]{25,}/);
            return match ? match[0] : '';
        }

        function getTargetSpreadsheetId() {
            const savedId = String(localStorage.getItem(GOOGLE_EXPORT_SPREADSHEET_ID_KEY) || '').trim();
            return savedId || (DEFAULT_TARGET_SPREADSHEET_ID || '').trim();
        }

        function getSpreadsheetUrlFromId(spreadsheetId) {
            const safeId = extractSpreadsheetId(spreadsheetId);
            return safeId ? `https://docs.google.com/spreadsheets/d/${safeId}/edit` : '';
        }

        function parseServerJsonResponse(rawText) {
            const raw = String(rawText || '').trim();
            if (!raw) return {};
            try {
                return JSON.parse(raw);
            } catch (err) {
                const result = { raw };
                const sheetMatch = raw.match(/https:\/\/docs\.google\.com\/spreadsheets\/[^\s"'<>]+/i);
                const folderMatch = raw.match(/https:\/\/drive\.google\.com\/[^\s"'<>]+/i);
                if (sheetMatch) result.sheetUrl = sheetMatch[0];
                if (folderMatch) result.folderUrl = folderMatch[0];
                return result;
            }
        }

        async function gsPromise(method, ...args) {
            const scriptUrl = getSharedAppUrl();
            const requestPayload = { action: method };

            if (method === 'saveState') {
                requestPayload.state = args[0] || snapshotStatePayload();
            }

            if (method === 'exportSummary') {
                Object.assign(requestPayload, args[0] || {});
            }

            const genericPayloadActions = ['saveDriveBackup', 'listDriveBackups', 'getDriveBackup', 'deleteDriveBackup', 'upsertRecord', 'deleteRecord', 'batchMutateRecords', 'getRecords', 'getAllRecords', 'getChanges'];
            if (genericPayloadActions.includes(method)) {
                Object.assign(requestPayload, args[0] || {});
            }

            let lastError = null;
            const timeoutMs = ['exportSummary', 'saveDriveBackup', 'getDriveBackup'].includes(method) ? 120000 : 20000;

            for (let attempt = 0; attempt < 2; attempt += 1) {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

                try {
                    const response = await fetch(scriptUrl, {
                        method: 'POST',
                        mode: 'cors',
                        cache: 'no-store',
                        redirect: 'follow',
                        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                        body: JSON.stringify(requestPayload),
                        signal: controller.signal
                    });

                    clearTimeout(timeoutId);

                    const raw = await response.text();
                    const result = parseServerJsonResponse(raw);

                    if (!response.ok) {
                        throw new Error(result.error || result.message || `HTTP ${response.status}`);
                    }

                    if (result.ok === false) {
                        throw new Error(result.error || result.message || 'The Apps Script returned an error.');
                    }

                    if (method === 'getState') {
                        return normalizeStatePayload(result.state || result.data || {});
                    }

                    if (method === 'saveState') {
                        localStorage.setItem(STORAGE_KEY, JSON.stringify(requestPayload.state || {}));
                    }

                    return result;
                } catch (err) {
                    clearTimeout(timeoutId);

                    lastError = err && err.name === 'AbortError'
                        ? new Error('Request timed out while reaching the shared Apps Script.')
                        : err;

                    if (attempt === 1) {
                        throw lastError;
                    }

                    await new Promise(resolve => setTimeout(resolve, 1200));
                }
            }

            throw lastError || new Error('Unknown Apps Script request failure.');
        }

        function showAlert(id, message, type = 'info') {
            const el = document.getElementById(id);
            if (!el) return;
            el.className = `alert show alert-${type}`;
            el.textContent = message;
            setTimeout(() => {
                el.className = 'alert alert-info';
                el.textContent = '';
            }, 3500);
        }

        function priorityLabel(priority) {
            if (priority === 'Emergency') return '<span class="pill priority-high">Emergency</span>';
            if (priority === 'Field Operation') return '<span class="pill priority-medium">Field Operation</span>';
            if (priority === 'Logistic') return '<span class="pill priority-medium">Logistic</span>';
            if (priority === 'Routine') return '<span class="pill priority-low">Routine</span>';
            if (priority === 'Administrative Support') return '<span class="pill priority-low">Administrative Support</span>';
            return `<span class="pill priority-low">${safeText(priority)}</span>`;
        }

        function statusLabel(status) {
            const normalized = String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'pending';
            return `<span class="pill status-${normalized}">${safeText(status)}</span>`;
        }

        function getPriorityRank(priority) {
            const priorityOrder = {
                'Emergency': 0,
                'Field Operation': 1,
                'Logistic': 2,
                'Routine': 3,
                'Administrative Support': 4
            };
            return Object.prototype.hasOwnProperty.call(priorityOrder, priority) ? priorityOrder[priority] : 99;
        }

        function formatDate(dateStr) {
            if (!dateStr) return '-';
            if (dateStr instanceof Date) {
                if (isNaN(dateStr.getTime())) return '-';
                return dateStr.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' });
            }
            const raw = String(dateStr).trim();
            if (!raw) return '-';
            const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00` : raw;
            const d = new Date(normalized);
            if (isNaN(d.getTime())) return raw;
            return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' });
        }

        function formatDateTime(iso) {
            if (!iso) return '-';
            return new Date(iso).toLocaleString('en-PH', {
                year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
            });
        }
        function formatTimeSafe(value) {
            if (!value) value = getCurrentTimeValue();

            const str = String(value).trim();
            const normalizedTime = normalizeTimeValue(str);
            if (normalizedTime) {
                const [hour, minute] = normalizedTime.split(':').map(Number);
                const temp = new Date();
                temp.setHours(hour, minute, 0, 0);
                return temp.toLocaleTimeString('en-PH', {
                    hour: 'numeric',
                    minute: '2-digit',
                    hour12: true
                });
            }

            const d = new Date(str);
            if (isNaN(d.getTime())) return formatTimeSafe(getCurrentTimeValue());

            return d.toLocaleTimeString('en-PH', {
                hour: 'numeric',
                minute: '2-digit',
                hour12: true
            });
        }


        function formatTimeNeededRange(startValue, durationHours, fallbackValue = '') {
            const suppliedRange = parseTimeRangeInput(startValue);
            if (suppliedRange) return suppliedRange.label;
            const start = firstValidTimeValue(startValue, fallbackValue, getCurrentTimeValue());
            const duration = Number(durationHours || 0);
            const startLabel = formatTimeSafe(start);
            if (!Number.isFinite(duration) || duration <= 0) {
                return startLabel;
            }
            const end = calculateEndTime(start, duration);
            return `${startLabel} to ${formatTimeSafe(end)}`;
        }

        function formatTimeNeededRangeForSheet(startValue, durationHours, fallbackValue = '') {
            return formatTimeNeededRange(startValue, durationHours, fallbackValue)
                .replace(/\s+/g, ' ')
                .trim();
        }

        function parseTripStops(value) {
            if (Array.isArray(value)) return value.map(stop => String(stop || '').trim()).filter(Boolean);
            return String(value || '')
                .split(/\n|,|\|/)
                .map(stop => stop.trim())
                .filter(Boolean);
        }

        function getTripStops() {
            return parseTripStops(document.getElementById('tripStops')?.value || '');
        }

        function buildTripChain(from, stops, to) {
            return [String(from || '').trim(), ...parseTripStops(stops), String(to || '').trim()].filter(Boolean);
        }

        function routeText(record) {
            if (!record) return '-';
            const chain = buildTripChain(record.fromLocation, record.tripStops, record.toLocation);
            if (chain.length) return chain.join(' → ');
            if (record.destination) return record.destination;
            return '-';
        }

        function calculateEndTime(startTime, durationHours) {
            const normalizedStart = firstValidTimeValue(startTime);
            const [h, m] = normalizedStart.split(':').map(Number);
            const totalMinutes = h * 60 + m + (Number(durationHours) * 60);
            const endHour = Math.floor((totalMinutes % (24 * 60)) / 60);
            const endMin = totalMinutes % 60;
            return String(endHour).padStart(2, '0') + ':' + String(endMin).padStart(2, '0');
        }

        function timeToMinutes(value) {
            const normalizedTime = firstValidTimeValue(value);
            const [h, m] = normalizedTime.split(':').map(Number);
            return h * 60 + m;
        }

        function overlaps(aStart, aEnd, bStart, bEnd) {
            return Math.max(timeToMinutes(aStart), timeToMinutes(bStart)) < Math.min(timeToMinutes(aEnd), timeToMinutes(bEnd));
        }

        /***** LGU PRODUCTION VALIDATION HELPERS *****/
        const LGU_TIME_12H_PATTERN = /^(0?[1-9]|1[0-2]):[0-5][0-9]\s?(AM|PM)$/i;
        const LGU_TIME_RANGE_12H_PATTERN = /^(0?[1-9]|1[0-2]):[0-5][0-9]\s?(AM|PM)\s*(?:to|-|–|—)\s*(0?[1-9]|1[0-2]):[0-5][0-9]\s?(AM|PM)$/i;

        function normalizePlateForValidation(value) {
            return String(value || '').trim().replace(/[\s-]/g, '').toUpperCase();
        }

        function setFieldValidationError(fieldId, message) {
            const field = document.getElementById(fieldId);
            if (field) {
                field.classList.add('field-error');
                field.setCustomValidity(message);
                field.reportValidity();
            }
            return false;
        }

        function clearFieldValidationError(fieldId) {
            const field = document.getElementById(fieldId);
            if (field) {
                field.classList.remove('field-error');
                field.setCustomValidity('');
            }
            return true;
        }

        function validateLguTimeField(fieldId, label) {
            const value = String(document.getElementById(fieldId)?.value || '').trim().replace(/\s+/g, ' ');
            if (!LGU_TIME_12H_PATTERN.test(value)) {
                return setFieldValidationError(fieldId, `${label} must use this format: 8:00 AM.`);
            }
            clearFieldValidationError(fieldId);
            return true;
        }

        function lguTimeLabelToMinutes(value) {
            const match = String(value || '').trim().match(/^(0?[1-9]|1[0-2]):([0-5][0-9])\s?(AM|PM)$/i);
            if (!match) return null;
            let hour = Number(match[1]);
            const minute = Number(match[2]);
            const meridiem = match[3].toUpperCase();
            if (meridiem === 'PM' && hour !== 12) hour += 12;
            if (meridiem === 'AM' && hour === 12) hour = 0;
            return hour * 60 + minute;
        }

        function parseLguTimeRangeLabel(value) {
            const raw = String(value || '').trim().replace(/\s+/g, ' ');
            if (!LGU_TIME_RANGE_12H_PATTERN.test(raw)) return null;
            const parts = raw.split(/\s*(?:to|-|–|—)\s*/i).filter(Boolean);
            if (parts.length !== 2) return null;
            const startMinutes = lguTimeLabelToMinutes(parts[0]);
            const endMinutes = lguTimeLabelToMinutes(parts[1]);
            if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) return null;
            return { startText: parts[0], endText: parts[1], startMinutes, endMinutes };
        }

        function validateLguTimeRangeField(fieldId, label) {
            const value = String(document.getElementById(fieldId)?.value || '').trim().replace(/\s+/g, ' ');
            const parsed = parseLguTimeRangeLabel(value);
            if (!parsed) {
                return setFieldValidationError(fieldId, `${label} must use this format: 8:00 AM to 12:00 PM. End time must be later than start time.`);
            }
            clearFieldValidationError(fieldId);
            return true;
        }

        function validateLguDateNotPast(fieldId, label) {
            const field = document.getElementById(fieldId);
            const value = field?.value || '';
            if (!value) return setFieldValidationError(fieldId, `${label} is required.`);
            const selected = new Date(`${value}T00:00:00`);
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            if (selected < today) {
                return setFieldValidationError(fieldId, `${label} cannot be earlier than today.`);
            }
            clearFieldValidationError(fieldId);
            return true;
        }

        function validateLguRequestDateTime() {
            const validRequestTime = validateLguTimeField('requestTime', 'Request time');
            const validTimeNeeded = validateLguTimeRangeField('timeNeeded', 'Time needed');
            const validDateNeeded = validateLguDateNotPast('dateNeeded', 'Date needed');
            return !!(validRequestTime && validTimeNeeded && validDateNeeded);
        }

        function validateLguVehicleDuplicate(vehicleName, plateNo, ignoreVehicleId = '') {
            const normalizedPlate = normalizePlateForValidation(plateNo);
            const normalizedName = String(vehicleName || '').trim().toLowerCase();
            return !state.vehicles.some(vehicle => {
                if (ignoreVehicleId && vehicle.id === ignoreVehicleId) return false;
                const existingPlate = normalizePlateForValidation(vehicle.plateNo);
                const existingName = String(vehicle.name || '').trim().toLowerCase();
                return (normalizedPlate && existingPlate === normalizedPlate) || (normalizedName && existingName === normalizedName);
            });
        }

        function validateLguDriverDuplicate(driverName) {
            const normalizedDriver = String(driverName || '').trim().replace(/\s+/g, ' ').toLowerCase();
            return !!normalizedDriver && !state.drivers.some(existing => String(existing || '').trim().replace(/\s+/g, ' ').toLowerCase() === normalizedDriver);
        }


        function getRequestById(id) {
            return state.requests.find(r => r.id === id);
        }

        function getVehicleById(id) {
            return state.vehicles.find(v => v.id === id);
        }

        function getDispatchByScheduleId(scheduleId) {
            return state.dispatchLogs.find(d => d.scheduleId === scheduleId);
        }

        function getRequestOdometerStartForSchedule(scheduleId) {
            const schedule = state.schedules.find(s => s.id === scheduleId);
            const request = schedule ? getRequestById(schedule.requestId) : null;
            const value = request?.odometerStart;
            return value === undefined || value === null ? '' : value;
        }

        function setDispatchOdometerStartFromSelectedSchedule(force = false) {
            const dispatchSelect = document.getElementById('dispatchScheduleId');
            const odometerStartInput = document.getElementById('odometerStart');
            if (!dispatchSelect || !odometerStartInput) return;
            const requestOdometerStart = getRequestOdometerStartForSchedule(dispatchSelect.value);
            if (force || !odometerStartInput.value.trim()) {
                odometerStartInput.value = requestOdometerStart === '' ? '' : String(requestOdometerStart);
            }
            odometerStartInput.placeholder = requestOdometerStart === ''
                ? 'Optional'
                : 'Auto-filled from request trip ticket';
        }

        const ROUTE_BARANGAYS = {
            'La Paz': ['Aguinaldo', 'Baldoza', 'Bantud', 'Banuyao', 'Burgos-Mabini-Plaza', 'Caingin', 'Divinagracia', 'Gustilo', 'Hinactacan', 'Ingore', 'Jereos', 'Laguda', 'Lopez Jaena Norte', 'Lopez Jaena Sur', 'Luna', 'Macarthur', 'Magdalo', 'Magsaysay Village', 'Nabitasan', 'Railway', 'Rizal', 'San Isidro', 'San Nicolas', 'Tabuc Suba', 'Ticud'],
            'Molo': ['Calumpang', 'Cochero', 'Compania', 'East Baluarte', 'East Timawa', 'Habog-habog Salvacion', 'Infante', 'Kasingkasing', 'Katilingban', 'Molo Boulevard', 'North Avanceña', 'North Baluarte', 'North Fundidor', 'North San Jose', 'Poblacion Molo', 'San Antonio', 'San Juan', 'San Pedro', 'South Baluarte', 'South Fundidor', 'South San Jose', 'Taal', 'Tap-oc', 'West Habog-habog', 'West Timawa'],
            'Arevalo': ['Bonifacio', 'Calaparan', 'Dulonan', 'Mohon', 'Quezon', 'San Jose', 'Santa Cruz', 'Santa Filomena', 'Santo Domingo', 'Santo Niño Norte', 'Santo Niño Sur', 'So-oc', 'Yulo Drive'],
            'Lapuz': ['Alalasan', 'Bo. Obrero', 'Don Esteban', 'Jalandoni-Estate', 'Lapuz Norte', 'Lapuz Sur', 'Libertad', 'Loboc', 'Mansaya', 'Progreso', 'Punong', 'Sinikway'],
            'Jaro': ['Arguelles', 'Balabago', 'Balantang', 'Benedicto', 'Bito-on', 'Buhang', 'Buntatala', 'Calubihan', 'Camalig', 'Cuartero', 'Cubay', 'Democracia', 'Desamparados', 'Dungon A', 'Dungon B', 'El 98 Castilla (Claudio Lopez)', 'Fajardo', 'Javellana', 'Lanit', 'Libertad Santa Isabel', 'Lopez Jaena', 'Luna', 'M. V. Hechanova', 'Marcelo H. del Pilar', 'Maria Cristina', 'Montinola', 'Our Lady of Fatima', 'Our Lady of Lourdes', 'Quintin Salas', 'Sambag', 'San Isidro', 'San Jose', 'San Pedro', 'San Roque', 'San Vicente', 'Seminario (Burgos Jalandoni)', 'Simon Ledesma', 'Tabuc Suba', 'Tacas', 'Tagbac', 'Taytay Zone II', 'Ungka'],
            'Mandurriao': ['Abeto Mirasol Taft South (Quirino Abeto)', 'Airport (Tabucan Airport)', 'Bakhaw', 'Bolilao', 'Buhang Taft North', 'Calahunan', 'Dungon', 'Guzman-Jesena', 'Hibao-an Norte', 'Hibao-an Sur', 'Navais', 'Oñate de Leon', 'Pale Benedicto Rizal', 'PHHC Block 17', 'PHHC Block 22 NHA', 'San Rafael', 'Santa Rosa', 'Tabucan'],
            'City Proper': ['Arsenal Aduana', 'Baybay Tanza', 'Bonifacio Tanza', 'Concepcion-Montes', 'Danao', 'Delgado-Jalandoni-Bagumbayan', 'Edganzon', 'Flores', 'General Hughes-Montes', 'Gloria', 'Hipodromo', 'Inday', 'Jalandoni-Wilson', 'Kahirupan', 'Kauswagan', 'Legaspi dela Rama', 'Liberation', 'Mabolo-Delgado', 'Magsaysay', 'Malipayon-Delgado', 'Maria Clara', 'Monica Blumentritt', 'Muelle Loney-Montes', 'Nonoy', 'Ortiz', 'Osmeña', 'President Roxas', 'Rima-Rizal', 'Rizal Estanzuela', 'Rizal Ibarra', 'Rizal Palapala I', 'Rizal Palapala II', 'Roxas Village', 'Sampaguita', 'San Agustin', 'San Felix', 'San Jose', 'Santo Rosario-Duran', 'Tanza-Esperanza', 'Timawa Tanza I', 'Timawa Tanza II', 'Veterans Village', 'Villa Anita', 'Yulo-Arroyo', 'Zamora-Melliza']
        };

        function populateRouteDistricts() {
            const districtSelect = document.getElementById('routeDistrict');
            const districts = ['La Paz', 'Jaro', 'Mandurriao', 'Molo', 'Lapuz', 'Arevalo', 'City Proper'];
            districtSelect.innerHTML = '<option value="">Select district</option>' + districts.map(d => `<option value="${d}">${d}</option>`).join('');
        }

        const routeChainState = [];
        const REPORT_LIST_PAGE_SIZE = 10;
        const GOOGLE_SHEETS_EXPORT_CHUNK_SIZE = 500;

        function countGoogleSheetPayloadRows(sheets) {
            return (Array.isArray(sheets) ? sheets : []).reduce((total, sheet) => {
                const values = Array.isArray(sheet?.values) ? sheet.values : [];
                return total + Math.max(0, values.length - 1);
            }, 0);
        }

        let prioritySummaryPage = 1;
        let idleVehiclesPage = 1;
        let detailSummaryPage = 1;
        let dispatchEntriesPage = 1;
        let approvalNotificationsPage = 1;
        let auditLogPage = 1;

        function populateRouteBarangays(selectedDistrict = '', selectedBarangay = '') {
            const barangaySelect = document.getElementById('routeBarangay');
            const barangays = ROUTE_BARANGAYS[selectedDistrict] || [];
            barangaySelect.disabled = !barangays.length;
            barangaySelect.innerHTML = '<option value="">Select barangay</option>' + barangays.map(name => `<option value="${name}">${name}</option>`).join('');
            if (selectedBarangay && barangays.includes(selectedBarangay)) {
                barangaySelect.value = selectedBarangay;
            }
            syncRouteTakenField();
        }

        function renderRouteChainStops() {
            const list = document.getElementById('routeChainStops');
            if (!list) return;
            if (!routeChainState.length) {
                list.innerHTML = '<div class="muted">No route stops added yet.</div>';
                return;
            }
            list.innerHTML = routeChainState.map((stop, index) => `
        <div class="mini-item">
          <strong>Stop ${index + 1}</strong>
          <div class="muted">${safeText(stop.district)} - ${safeText(stop.barangay)}</div>
          <div class="inline-actions" style="margin-top:10px;">
            <button type="button" class="btn btn-danger" onclick="removeRouteStop(${index})">Remove</button>
          </div>
        </div>
      `).join('');
        }

        function syncRouteTakenField() {
            const district = document.getElementById('routeDistrict').value;
            const barangay = document.getElementById('routeBarangay').value;
            const committed = routeChainState.map(stop => `${stop.district} - ${stop.barangay}`);
            const pending = district && barangay ? `${district} - ${barangay}` : '';
            document.getElementById('routeTaken').value = [...committed, ...(pending ? [pending] : [])].join(' → ');
        }

        function addRouteStop() {
            const district = document.getElementById('routeDistrict').value;
            const barangay = document.getElementById('routeBarangay').value;
            if (!district || !barangay) {
                showAlert('dispatchAlert', 'Please select both district and barangay before adding a route stop.', 'danger');
                return false;
            }
            routeChainState.push({ district: cleanInput(district), barangay: cleanInput(barangay) });
            renderRouteChainStops();
            document.getElementById('routeDistrict').value = '';
            populateRouteBarangays();
            document.getElementById('routeBarangay').value = '';
            syncRouteTakenField();
            return true;
        }

        function removeRouteStop(index) {
            routeChainState.splice(index, 1);
            renderRouteChainStops();
            syncRouteTakenField();
        }

        function resetRouteChainBuilder() {
            routeChainState.length = 0;
            populateRouteDistricts();
            populateRouteBarangays();
            renderRouteChainStops();
            syncRouteTakenField();
        }

        function initializeRouteSelectors(selectedStops = []) {
            resetRouteChainBuilder();
            if (Array.isArray(selectedStops) && selectedStops.length) {
                selectedStops.forEach(stop => {
                    if (stop && ROUTE_BARANGAYS[stop.district] && ROUTE_BARANGAYS[stop.district].includes(stop.barangay)) {
                        routeChainState.push({ district: cleanInput(stop.district), barangay: cleanInput(stop.barangay) });
                    }
                });
                renderRouteChainStops();
                syncRouteTakenField();
            }
        }

        function pushNotification(targetRole, message, type = 'info', requestId = null) {
            const notification = {
                id: uid('note'),
                targetRole,
                message,
                type,
                requestId,
                createdAt: new Date().toISOString(),
                read: false
            };
            state.notifications.unshift(notification);
            queueRecordUpsert(RECORD_TABLES.notifications, notification);
            return notification;
        }

        function markNotificationsRead(role) {
            state.notifications.forEach(note => {
                if (note.targetRole === role) note.read = true;
            });
        }

        function seedDefaults() {
            if (!state.vehicles.length) {
                state.vehicles = [
                    { id: 'veh_pickup', name: 'Pickup', plateNo: 'ILO-201', type: 'Pickup' },
                    { id: 'veh_van', name: 'Van', plateNo: 'ILO-202', type: 'Van' },
                    { id: 'veh_truck', name: 'Truck', plateNo: 'DEF-789', type: 'Truck' },
                    { id: 'veh_motorcycle', name: 'Motorcycle', plateNo: 'ILO-204', type: 'Motorcycle' },
                    { id: 'veh_ambulance', name: 'Ambulance', plateNo: 'ILO-203', type: 'Ambulance' }
                ];
            }
            if (!state.vehicles.some(vehicle => String(vehicle.name || '').trim().toLowerCase() === 'motorcycle' || String(vehicle.type || '').trim().toLowerCase() === 'motorcycle')) {
                state.vehicles.push({ id: 'veh_motorcycle', name: 'Motorcycle', plateNo: 'ILO-204', type: 'Motorcycle' });
            }
            if (!state.drivers.length) {
                state.drivers = ['Dela Cruz', 'Santos', 'Reyes', 'Garcia'];
            }
        }

        function formatClockTime(date = new Date()) {
            return date.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
        }


        function updateDashboardDigitalClock() {
            const now = new Date();
            const timeEl = document.getElementById('dashboardDigitalTime');
            const dateEl = document.getElementById('dashboardDigitalDate');
            if (timeEl) {
                timeEl.textContent = now.toLocaleTimeString('en-PH', {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: true,
                    timeZone: 'Asia/Manila'
                });
            }
            if (dateEl) {
                dateEl.textContent = now.toLocaleDateString('en-PH', {
                    weekday: 'long',
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    timeZone: 'Asia/Manila'
                });
            }
        }

        function setSyncStatus(message, tone = 'info') {
            const pill = document.getElementById('syncStatusPill');
            const label = document.getElementById('syncStatusLabel');
            const textEl = document.getElementById('syncStatusText');
            const statusClass = tone === 'danger'
                ? 'priority-high'
                : tone === 'working'
                    ? 'status-ongoing'
                    : tone === 'success'
                        ? 'status-approved'
                        : 'status-pending';

            if (pill) pill.className = `pill ${statusClass}`;
            if (label) {
                label.textContent = tone === 'danger'
                    ? 'Offline'
                    : tone === 'working'
                        ? 'Syncing'
                        : tone === 'success'
                            ? 'Synced'
                            : 'Ready';
            }
            if (textEl) textEl.textContent = message;
            if (document.getElementById('currentSyncStatusText')) updateBackendSettingsPanel();
        }

        async function flushRemoteSync() {
            if (syncInProgress || !pendingSyncJob) return false;
            syncInProgress = true;
            setButtonLoading('manualSyncBtn', true);
            const job = pendingSyncJob;
            pendingSyncJob = null;

            try {
                trimLocalMemory(); // 10/10 UPGRADE: Trim memory before payload dispatch
                await gsPromise('saveState', job.payload);
                lastRemoteStateHash = job.payloadHash || getStatePayloadHash(job.payload);
                lastSyncStamp = formatClockTime(new Date());
                setSyncStatus(`Shared data synced at ${lastSyncStamp}.`, 'success');
                if (job.messageTargetId && job.messageText) showAlert(job.messageTargetId, job.messageText, job.type);
                return true;
            } catch (err) {
                pendingSyncJob = job;
                setSyncStatus('Saved locally. Shared sync is temporarily unavailable.', 'danger');
                if (job.messageTargetId) {
                    showAlert(job.messageTargetId, 'Saved locally. Shared sync will retry automatically.', 'info');
                }
                return false;
            } finally {
                syncInProgress = false;
                setButtonLoading('manualSyncBtn', false, 'Sync Now');
                if (pendingSyncJob) {
                    clearTimeout(syncDebounceTimer);
                    syncDebounceTimer = setTimeout(flushRemoteSync, 1200);
                }
            }
        }

        function persistState(messageTargetId = null, messageText = '', type = 'success') {
            trimLocalMemory();
            const payload = snapshotStatePayload();
            localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
            lastRemoteStateHash = getStatePayloadHash(payload);
            ensureAutomaticBackups();

            if (messageTargetId && messageText) {
                showAlert(messageTargetId, messageText, type);
            }

            setSyncStatus(recordSyncQueue.length
                ? `Queued ${recordSyncQueue.length} record-level update(s) for team sync.`
                : 'Local changes saved. Firebase sync is ready.', recordSyncQueue.length ? 'working' : 'success');

            scheduleRecordSyncFlush(250);
            scheduleFullStateSnapshot();
        }

        function parsePassengerNames(value) {
            if (Array.isArray(value)) return value.map(name => String(name || '').trim()).filter(Boolean);
            return String(value || '')
                .split(/\n|,/)
                .map(name => name.trim())
                .filter(Boolean);
        }

        function getPassengerNames() {
            return parsePassengerNames(document.getElementById('passengerNames').value);
        }

        function syncPassengerNameField(names) {
            const cleanNames = parsePassengerNames(names);
            document.getElementById('passengerNames').value = cleanNames.join(', ');
            document.getElementById('passengerNamesList').innerHTML = cleanNames.length
                ? cleanNames.map((name, index) => `<span class="passenger-chip">${safeText(name)}<button type="button" onclick="removePassengerName(${index})" aria-label="Remove passenger">&times;</button></span>`).join('')
                : '<span class="muted"></span>';
            if (cleanNames.length) {
                document.getElementById('passengers').value = cleanNames.length;
            }
        }

        function addPassengerName() {
            const entry = document.getElementById('passengerNameEntry');
            const incomingNames = parsePassengerNames(entry.value).map(name => cleanInput(name)).filter(Boolean);
            if (!incomingNames.length) return;
            const updatedNames = [...getPassengerNames(), ...incomingNames];
            syncPassengerNameField(updatedNames);
            entry.value = '';
            entry.focus();
        }

        function removePassengerName(index) {
            const updatedNames = getPassengerNames().filter((_, itemIndex) => itemIndex !== index);
            syncPassengerNameField(updatedNames);
            if (!updatedNames.length) {
                document.getElementById('passengers').value = '';
            }
        }

        function resetPassengerNameBuilder() {
            document.getElementById('passengerNameEntry').value = '';
            syncPassengerNameField([]);
        }

        function syncTripStopField(stops) {
            const cleanStops = parseTripStops(stops);
            document.getElementById('tripStops').value = cleanStops.join(' | ');
            document.getElementById('tripStopList').innerHTML = cleanStops.length
                ? cleanStops.map((stop, index) => `<span class="trip-stop-chip">${safeText(stop)}<button type="button" onclick="removeTripStop(${index})" aria-label="Remove stop">&times;</button></span>`).join('')
                : '<span class="muted">No middle stops added.</span>';
            updateTripChainPreview();
        }

        function updateTripChainPreview() {
            const from = document.getElementById('fromLocation').value.trim();
            const to = document.getElementById('toLocation').value.trim();
            const chain = buildTripChain(from, getTripStops(), to);
            document.getElementById('tripChainPreview').textContent = chain.length
                ? `Trip chain preview: ${chain.join(' → ')}`
                : 'Trip chain preview: enter From and To, then add any middle stops if needed.';
        }

        function addTripStop() {
            const entry = document.getElementById('tripStopEntry');
            const incomingStops = parseTripStops(entry.value).map(stop => cleanInput(stop)).filter(Boolean);
            if (!incomingStops.length) return;
            const updatedStops = [...getTripStops(), ...incomingStops];
            syncTripStopField(updatedStops);
            entry.value = '';
            entry.focus();
        }

        function removeTripStop(index) {
            const updatedStops = getTripStops().filter((_, itemIndex) => itemIndex !== index);
            syncTripStopField(updatedStops);
        }

        function resetTripStopBuilder() {
            document.getElementById('tripStopEntry').value = '';
            syncTripStopField([]);
            updateTripChainPreview();
        }

        function getRequestFormPrintValue(id, fallback = '-') {
            const field = document.getElementById(id);
            if (!field) return fallback;
            const value = field.value == null ? '' : String(field.value).trim();
            return value || fallback;
        }

        function printFastRequestPortal() {
            ensureRequestDateTime(false);
            ensureTrackingNumber();
            updateTripChainPreview();

            const passengerNames = getPassengerNames();
            const tripStops = getTripStops();
            const fromLocation = getRequestFormPrintValue('fromLocation', '');
            const toLocation = getRequestFormPrintValue('toLocation', '');
            const route = buildTripChain(fromLocation, tripStops, toLocation).join(' → ') || '-';
            const requestTime = formatTimeSafe(getRequestFormPrintValue('requestTime', getCurrentTimeValue()));
            const timeNeededRange = normalizeTimeNeededFieldOrNow(document.getElementById('timeNeeded')).label;
            const odometerStart = getRequestFormPrintValue('requestOdometerStart', 'To be filled');
            const ticketNo = getRequestFormPrintValue('trackingNumber', 'Auto-generated');
            const printWindow = window.open('', '_blank');

            if (!printWindow) {
                showAlert('requestAlert', 'Popup was blocked. Please allow popups to print the request form.', 'danger');
                return;
            }

            const printableHtml = `<!DOCTYPE html>
<html>
<head>
  <title>Fast Request Portal Form ${escapeHtml(ticketNo)}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #111827; background: #ffffff; }
    .print-toolbar { padding: 10px 0 14px; text-align: center; }
    .print-toolbar button { border: 0; border-radius: 8px; padding: 10px 14px; font-weight: 700; cursor: pointer; background: #1d4ed8; color: #ffffff; }
    .sheet { width: 186mm; min-height: 273mm; margin: 0 auto; border: 1.5px solid #111827; padding: 12mm; background: #ffffff; }
    .header { text-align: center; border-bottom: 2px solid #111827; padding-bottom: 10px; margin-bottom: 12px; }
    .header p { margin: 2px 0; font-size: 11px; }
    .header h1 { margin: 4px 0; font-size: 18px; text-transform: uppercase; letter-spacing: 0.04em; }
    .ticket-no { display: inline-block; border: 1px solid #111827; padding: 6px 10px; margin-top: 8px; font-weight: 700; font-size: 12px; }
    .section-title { margin: 14px 0 8px; padding: 6px 8px; background: #f1f5f9; border: 1px solid #cbd5e1; font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }
    .grid-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px 12px; }
    .field { min-height: 37px; border-bottom: 1px solid #9ca3af; padding: 5px 0; }
    .wide { grid-column: 1 / -1; }
    .label { display: block; font-size: 9.5px; color: #4b5563; text-transform: uppercase; font-weight: 800; letter-spacing: 0.04em; }
    .value { display: block; margin-top: 3px; font-size: 12px; font-weight: 700; line-height: 1.35; white-space: pre-wrap; }
    .note { margin-top: 10px; padding: 8px; border: 1px dashed #94a3b8; font-size: 10px; color: #334155; line-height: 1.35; }
    .signatures { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-top: 28px; text-align: center; }
    .sig-line { border-top: 1px solid #111827; padding-top: 6px; min-height: 42px; font-size: 10px; font-weight: 800; }
    .actual-size { text-align: center; margin-top: 8px; font-size: 9.5px; color: #4b5563; }
    @media print {
      body { margin: 0; }
      .print-toolbar { display: none; }
      .sheet { margin: 0; width: auto; min-height: auto; border-width: 1px; box-shadow: none; page-break-after: avoid; }
      .actual-size { display: block; }
    }
  </style>
</head>
<body>
  <div class="print-toolbar"><button onclick="window.print()">Print Actual Size</button></div>
  <div class="sheet">
    <div class="header">
      <p>Republic of the Philippines</p>
      <h1>LGU Iloilo City Fast Request Portal Form</h1>
      <p>Vehicle Scheduling Request / Trip Ticket Details</p>
      <div class="ticket-no">Tracking No.: ${escapeHtml(ticketNo)}</div>
    </div>

    <div class="section-title">Requester Information</div>
    <div class="grid">
      <div class="field"><span class="label">Office / Department</span><span class="value">${escapeHtml(getRequestFormPrintValue('office'))}</span></div>
      <div class="field"><span class="label">Requesting Officer</span><span class="value">${escapeHtml(getRequestFormPrintValue('requestingOfficer'))}</span></div>
      <div class="field"><span class="label">Request Date</span><span class="value">${escapeHtml(formatDate(getRequestFormPrintValue('requestDate', '')))}</span></div>
      <div class="field"><span class="label">Request Time</span><span class="value">${escapeHtml(requestTime)}</span></div>
    </div>

    <div class="section-title">Trip Details</div>
    <div class="grid">
      <div class="field wide"><span class="label">Purpose of Trip</span><span class="value">${escapeHtml(getRequestFormPrintValue('purpose'))}</span></div>
      <div class="field"><span class="label">Priority Level</span><span class="value">${escapeHtml(getRequestFormPrintValue('priority'))}</span></div>
      <div class="field"><span class="label">Date Needed</span><span class="value">${escapeHtml(formatDate(getRequestFormPrintValue('dateNeeded', '')))}</span></div>
      <div class="field"><span class="label">Time Needed</span><span class="value">${escapeHtml(timeNeededRange)}</span></div>
      <div class="field"><span class="label">Vehicle Type Needed</span><span class="value">${escapeHtml(getRequestFormPrintValue('vehicleType'))}</span></div>
      <div class="field wide"><span class="label">Route / Trip Chain</span><span class="value">${escapeHtml(route)}</span></div>
    </div>

    <div class="section-title">Passengers and Assignment Details</div>
    <div class="grid-3">
      <div class="field"><span class="label">No. of Passengers</span><span class="value">${escapeHtml(getRequestFormPrintValue('passengers'))}</span></div>
      <div class="field"><span class="label">Manual Driver</span><span class="value">${escapeHtml(getRequestFormPrintValue('manualDriverName'))}</span></div>
      <div class="field"><span class="label">Odometer Start</span><span class="value">${escapeHtml(odometerStart)}</span></div>
      <div class="field wide"><span class="label">Passenger Names</span><span class="value">${escapeHtml(passengerNames.join(', ') || '-')}</span></div>
      <div class="field"><span class="label">Manual Vehicle Name</span><span class="value">${escapeHtml(getRequestFormPrintValue('manualVehicleName'))}</span></div>
      <div class="field"><span class="label">Manual Plate No.</span><span class="value">${escapeHtml(getRequestFormPrintValue('manualPlateNo'))}</span></div>
    </div>

    <div class="note"><strong>Print layout:</strong> This page is formatted for A4 portrait at actual size. In the browser print dialog, choose Scale: 100% or Actual Size and turn off browser headers/footers if preferred.</div>

    <div class="signatures">
      <div class="sig-line">Requested By</div>
      <div class="sig-line">Approved By</div>
      <div class="sig-line">Driver / Received By</div>
    </div>
    <div class="actual-size">Actual Size Print Layout • A4 Portrait • Generated from Fast Request Portal</div>
  </div>
</body>
</html>`;

            printWindow.document.open();
            printWindow.document.write(printableHtml);
            printWindow.document.close();
            printWindow.focus();
            setTimeout(() => printWindow.print(), 150);
        }

        function addRequest(evt) {
            evt.preventDefault();
            if (!validateLguRequestDateTime()) {
                showAlert('requestAlert', 'Please use the required date and time format before submitting.', 'danger');
                return;
            }
            const passengerNames = getPassengerNames();
            const passengerCount = passengerNames.length || Number(document.getElementById('passengers').value);
            const fromLocation = cleanInput(document.getElementById('fromLocation').value);
            const toLocation = cleanInput(document.getElementById('toLocation').value);
            const tripStops = getTripStops();
            const tripChain = buildTripChain(fromLocation, tripStops, toLocation);
            const manualDriverName = cleanInput(document.getElementById('manualDriverName').value);
            const manualVehicleName = cleanInput(document.getElementById('manualVehicleName').value);
            const manualPlateNo = cleanInput(document.getElementById('manualPlateNo').value).toUpperCase();
            const vehicleType = document.getElementById('vehicleType').value;
            ensureRequestDateTime(false);
            ensureTrackingNumber();
            const requestDate = document.getElementById('requestDate').value;
            const requestTime = normalizeTimeFieldOrNow(document.getElementById('requestTime'));
            const timeNeededInfo = normalizeTimeNeededFieldOrNow(document.getElementById('timeNeeded'));
            const timeNeeded = timeNeededInfo.start;
            const requestTrackingNumber = document.getElementById('trackingNumber').value.trim() || generateTrackingNumber();
            document.getElementById('trackingNumber').value = requestTrackingNumber;
            const requestOdometerStartRaw = document.getElementById('requestOdometerStart')?.value || '';
            const requestOdometerStart = requestOdometerStartRaw === '' ? '' : Number(requestOdometerStartRaw);
            if (requestOdometerStart !== '' && (!Number.isFinite(requestOdometerStart) || requestOdometerStart < 0)) {
                showAlert('requestAlert', 'Odometer Start must be a valid non-negative number.', 'danger');
                return;
            }
            const request = {
                id: uid('req'),
                trackingNumber: requestTrackingNumber,
                requestDate,
                requestTime,
                office: cleanInput(document.getElementById('office').value),
                requestingOfficer: cleanInput(document.getElementById('requestingOfficer').value),
                purpose: cleanInput(document.getElementById('purpose').value),
                priority: document.getElementById('priority').value,
                dateNeeded: document.getElementById('dateNeeded').value,
                timeNeeded,
                timeNeededEnd: timeNeededInfo.end,
                timeNeededRange: timeNeededInfo.label,
                duration: Number(timeNeededInfo.duration || 1),
                fromLocation,
                toLocation,
                tripStops: tripStops.join(' | '),
                destination: tripChain.join(' → '),
                passengers: passengerCount,
                passengerNames: passengerNames.map(name => cleanInput(name)).filter(Boolean).join(', '),
                vehicleType,
                manualDriverName,
                manualVehicleName,
                manualPlateNo,
                odometerStart: requestOdometerStart,
                deptApproval: 'Pending',
                dispatcherApproval: 'Pending',
                status: 'For Approval',
                adminRemarks: '',
                submittedByRole: 'secondary',
                createdAt: new Date().toISOString()
            };

            if (!request.requestDate || !request.requestTime || !request.office || !request.requestingOfficer || !request.purpose || !request.dateNeeded || !request.timeNeeded || !request.duration || !request.fromLocation || !request.toLocation || !request.passengers) {
                showAlert('requestAlert', 'Please complete all required request fields before submitting.', 'danger');
                return;
            }

            if (manualDriverName && !hasDriverDuplicate(manualDriverName)) {
                state.drivers.push(manualDriverName);
                queueRecordUpsert(RECORD_TABLES.drivers, normalizeDriverRecord(manualDriverName));
            }

            if (manualVehicleName || manualPlateNo) {
                const existingVehicle = findVehicleDuplicate(manualVehicleName, manualPlateNo);
                if (!existingVehicle) {
                    const manualVehicleRecord = {
                        id: uid('veh'),
                        name: manualVehicleName || `Manual Vehicle ${state.vehicles.length + 1}`,
                        plateNo: manualPlateNo || `MANUAL-${String(state.vehicles.length + 1).padStart(3, '0')}`,
                        type: vehicleType
                    };
                    state.vehicles.push(manualVehicleRecord);
                    queueRecordUpsert(RECORD_TABLES.vehicles, manualVehicleRecord);
                } else {
                    if (!cleanInput(existingVehicle.name) && manualVehicleName) existingVehicle.name = manualVehicleName;
                    if ((!cleanInput(existingVehicle.plateNo) || cleanInput(existingVehicle.plateNo) === 'MANUAL') && manualPlateNo) existingVehicle.plateNo = manualPlateNo;
                    if (!cleanInput(existingVehicle.type) && vehicleType) existingVehicle.type = vehicleType;
                    queueRecordUpsert(RECORD_TABLES.vehicles, existingVehicle);
                }
            }

            state.requests.unshift(request);
            queueRecordUpsert(RECORD_TABLES.requests, request);
            logAudit('Request Submitted', 'Request', request.id, `Request submitted by ${request.office}.`, { trackingNumber: request.trackingNumber, office: request.office, route: routeText(request), priority: request.priority, odometerStart: request.odometerStart });
            pushNotification('admin', `New ${request.priority.toLowerCase()} priority request from ${request.office} needs approval.`, 'info', request.id);
            evt.target.reset();
            ensureRequestDateTime(true);
            ensureTrackingNumber();
            resetPassengerNameBuilder();
            resetTripStopBuilder();
            renderAll();
            switchTab('requests');
            persistState('requestAlert', 'Request submitted successfully. Manual driver and vehicle entries were synced without duplicates.', 'success');
        }

        function getApprovalRemark(id) {
            return cleanInput(document.getElementById(`approvalRemark_${id}`)?.value || '');
        }

        function approveRequest(id) {
            const request = getRequestById(id);
            if (!request) return;
            if (state.schedules.some(schedule => schedule.requestId === id)) {
                repairScheduledRequestStatuses(true);
                renderAll();
                persistState('approvalAlert', 'This request is already scheduled, so it was removed from the approval queue.', 'info');
                return;
            }
            const remarks = getApprovalRemark(id);
            request.status = 'Approved';
            request.deptApproval = 'Approved';
            request.dispatcherApproval = 'Approved';
            request.adminRemarks = remarks || 'Approved and ready for scheduling.';
            request.updatedAt = new Date().toISOString();
            queueRecordUpsert(RECORD_TABLES.requests, request);
            logAudit('Request Approved', 'Request', request.id, `Request approved for ${request.office}.`, { trackingNumber: request.trackingNumber, remarks: request.adminRemarks });
            pushNotification('secondary', `${request.office} request was approved and is ready for scheduling.`, 'success', id);
            renderAll();
            persistState('approvalAlert', 'Request approved and saved to team sync. You can now create the schedule once.', 'success');
            flushRecordSyncQueue().catch(() => { });
        }

        function rejectRequest(id) {
            const request = getRequestById(id);
            if (!request) return;
            const remarks = getApprovalRemark(id);
            if (!remarks) {
                showAlert('approvalAlert', 'Please add a short rejection reason before rejecting the request.', 'danger');
                return;
            }
            request.status = 'Rejected';
            request.deptApproval = 'Rejected';
            request.dispatcherApproval = 'Rejected';
            request.adminRemarks = remarks;
            request.updatedAt = new Date().toISOString();
            queueRecordUpsert(RECORD_TABLES.requests, request);
            logAudit('Request Rejected', 'Request', request.id, `Request rejected for ${request.office}.`, { trackingNumber: request.trackingNumber, remarks });
            pushNotification('secondary', `${request.office} request was rejected. Check admin remarks for details.`, 'danger', id);
            renderAll();
            persistState('approvalAlert', 'Request rejected and saved on this device.', 'info');
        }


        function getRequestDateWindow(request) {
            if (!request) return null;
            return {
                start: request.timeNeeded,
                end: calculateEndTime(request.timeNeeded, request.duration)
            };
        }

        function isVehicleAvailableForRequest(vehicleId, request, ignoreScheduleId = '') {
            if (!vehicleId || !request) return false;
            const window = getRequestDateWindow(request);
            if (!window) return false;
            return !state.schedules.some(schedule => {
                if (ignoreScheduleId && schedule.id === ignoreScheduleId) return false;
                if (schedule.vehicleId !== vehicleId) return false;
                if (schedule.status === 'Cancelled') return false;
                const scheduledRequest = getRequestById(schedule.requestId);
                if (!scheduledRequest || scheduledRequest.dateNeeded !== request.dateNeeded) return false;
                const scheduledWindow = getRequestDateWindow(scheduledRequest);
                return overlaps(window.start, window.end, scheduledWindow.start, scheduledWindow.end);
            });
        }

        function getCandidateVehiclesForRequest(request) {
            if (!request) return [];
            const manualName = String(request.manualVehicleName || '').trim().toLowerCase();
            const manualPlate = String(request.manualPlateNo || '').trim().toUpperCase();
            const preferredType = String(request.vehicleType || '').trim().toLowerCase();
            return [...state.vehicles].sort((a, b) => {
                const score = vehicle => {
                    let value = 0;
                    if (!isVehicleAvailableForRequest(vehicle.id, request)) value -= 1000;
                    if (manualName && String(vehicle.name || '').trim().toLowerCase() === manualName) value += 100;
                    if (manualPlate && String(vehicle.plateNo || '').trim().toUpperCase() === manualPlate) value += 120;
                    if (preferredType && String(vehicle.type || '').trim().toLowerCase() === preferredType) value += 40;
                    if ((request.passengers || 0) >= 5 && /van|ambulance/i.test(String(vehicle.type || ''))) value += 10;
                    if ((request.passengers || 0) <= 3 && /sedan|pickup/i.test(String(vehicle.type || ''))) value += 5;
                    return value;
                };
                return score(b) - score(a);
            });
        }

        function getRecommendedVehicleId(requestId) {
            const request = getRequestById(requestId);
            if (!request) return '';
            const candidates = getCandidateVehiclesForRequest(request);
            const available = candidates.find(vehicle => isVehicleAvailableForRequest(vehicle.id, request));
            return available ? available.id : (candidates[0]?.id || '');
        }

        function refreshScheduleAssignmentUi() {
            const requestIdEl = document.getElementById('scheduleRequestId');
            const vehicleEl = document.getElementById('scheduleVehicleId');
            const driverEl = document.getElementById('scheduleDriver');
            const modeEl = document.getElementById('scheduleAssignMode');
            const hintEl = document.getElementById('scheduleVehicleHint');
            if (!requestIdEl || !vehicleEl || !driverEl || !modeEl || !hintEl) return;
            const request = getRequestById(requestIdEl.value);
            if (!request) {
                hintEl.value = '';
                return;
            }
            const recommendedId = getRecommendedVehicleId(request.id);
            const recommendedVehicle = getVehicleById(recommendedId);
            const requestedVehicleName = String(request.manualVehicleName || '').trim();
            const requestedPlate = String(request.manualPlateNo || '').trim();
            const availableText = recommendedVehicle
                ? `${recommendedVehicle.name} • ${recommendedVehicle.plateNo} (${recommendedVehicle.type})`
                : 'No matching fleet vehicle found';
            const requestedText = requestedVehicleName
                ? ` Requested preference: ${requestedVehicleName}${requestedPlate ? ` • ${requestedPlate}` : ''}.`
                : '';
            hintEl.value = modeEl.value === 'auto'
                ? `Auto assign: ${availableText}.${requestedText}`.trim()
                : `Manual mode. Suggested: ${availableText}.${requestedText}`.trim();
            vehicleEl.disabled = modeEl.value === 'auto';
            if (recommendedId) {
                vehicleEl.value = recommendedId;
            }
            const manualDriver = String(request.manualDriverName || '').trim();
            const hasManualDriver = manualDriver && Array.from(driverEl.options).some(option => option.value === manualDriver);
            if (manualDriver && !hasManualDriver) {
                const option = document.createElement('option');
                option.value = manualDriver;
                option.textContent = `${manualDriver} (requested)`;
                driverEl.appendChild(option);
            }
            if (manualDriver) {
                driverEl.value = manualDriver;
            }
        }

        function populateReportBarangays() {
            const district = document.getElementById('reportDistrictFilter')?.value || '';
            const barangaySelect = document.getElementById('reportBarangayFilter');
            if (!barangaySelect) return;
            const current = barangaySelect.value;
            const barangays = ROUTE_BARANGAYS[district] || [];
            barangaySelect.innerHTML = '<option value="">All Barangays</option>' + barangays.map(name => `<option value="${name}">${name}</option>`).join('');
            if (barangays.includes(current)) {
                barangaySelect.value = current;
            }
        }

        function addSchedule(evt) {
            evt.preventDefault();
            const requestId = document.getElementById('scheduleRequestId').value;
            const assignMode = document.getElementById('scheduleAssignMode').value || 'auto';
            let vehicleId = document.getElementById('scheduleVehicleId').value;
            const driver = document.getElementById('scheduleDriver').value;
            const status = document.getElementById('scheduleStatus').value || 'Ongoing';

            if (assignMode === 'auto') {
                vehicleId = getRecommendedVehicleId(requestId);
            }

            if (!requestId || !vehicleId || !driver) {
                showAlert('scheduleAlert', 'Please select a ready request, vehicle, and driver.', 'danger');
                return;
            }

            const request = getRequestById(requestId);
            if (!request || request.status !== 'Approved') {
                showAlert('scheduleAlert', 'Only admin-approved requests can be scheduled.', 'danger');
                return;
            }

            if (!request.dateNeeded || !request.timeNeeded || !request.duration) {
                showAlert('scheduleAlert', 'Selected request has incomplete date or time information. Review the request before scheduling.', 'danger');
                return;
            }

            const start = request.timeNeeded;
            const end = calculateEndTime(request.timeNeeded, request.duration);

            const conflict = state.schedules.find(s => {
                if (['Cancelled', 'Completed', 'Deleted', 'Archived'].includes(s.status)) return false;
                const req = getRequestById(s.requestId);
                if (!req || req.dateNeeded !== request.dateNeeded || s.vehicleId !== vehicleId) return false;
                const reqEnd = calculateEndTime(req.timeNeeded, req.duration);
                return overlaps(start, end, req.timeNeeded, reqEnd);
            });

            if (conflict) {
                const conflictReq = getRequestById(conflict.requestId);
                const isEmergency = request.priority === 'Emergency';
                const conflictingIsEmergency = conflictReq && conflictReq.priority === 'Emergency';
                if (!(isEmergency && !conflictingIsEmergency)) {
                    showAlert('scheduleAlert', 'Scheduling conflict detected for the selected vehicle and time.', 'danger');
                    return;
                }
                showAlert('scheduleAlert', 'Emergency request override detected. Review overlapping trip before final dispatch.', 'info');
            }

            if (state.schedules.some(s => s.requestId === requestId)) {
                showAlert('scheduleAlert', 'This request is already scheduled.', 'danger');
                return;
            }

            const normalizedScheduleStatus = getNormalizedScheduleStatus(status);
            const scheduleRecord = { id: uid('sch'), requestId, vehicleId, driver, status: normalizedScheduleStatus, assignMode, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
            state.schedules.unshift(scheduleRecord);
            queueRecordUpsert(RECORD_TABLES.schedules, scheduleRecord);

            request.status = getRequestStatusForScheduleStatus(normalizedScheduleStatus);
            request.adminRemarks = request.status === 'Scheduled' ? 'Approved and scheduled.' : request.adminRemarks;
            request.updatedAt = new Date().toISOString();
            queueRecordUpsert(RECORD_TABLES.requests, request);

            const assignedVehicle = getVehicleById(vehicleId);
            logAudit('Schedule Created', 'Schedule', scheduleRecord.id, `Trip scheduled for ${request.office}.`, { trackingNumber: request.trackingNumber, vehicle: assignedVehicle ? `${assignedVehicle.name} ${assignedVehicle.plateNo}` : '', driver, status: normalizedScheduleStatus });
            pushNotification('secondary', `${request.office} request has been scheduled by admin.`, 'success', requestId);
            evt.target.reset();
            document.getElementById('scheduleStatus').value = 'Ongoing';
            document.getElementById('scheduleAssignMode').value = 'auto';
            renderAll();
            persistState('scheduleAlert', 'Trip added to scheduling board and saved to team sync. It will not return to the approval queue.', 'success');
            flushRecordSyncQueue().catch(() => { });
        }

        function addDispatchLog(evt) {
            evt.preventDefault();
            const scheduleId = document.getElementById('dispatchScheduleId').value;
            if (!scheduleId) {
                showAlert('dispatchAlert', 'Please select a scheduled trip first.', 'danger');
                return;
            }

            const existing = getDispatchByScheduleId(scheduleId);
            if (existing) {
                showAlert('dispatchAlert', 'A quick trip update already exists for this schedule.', 'danger');
                return;
            }

            const schedule = state.schedules.find(s => s.id === scheduleId);
            const request = schedule ? getRequestById(schedule.requestId) : null;
            const odometerStartRaw = document.getElementById('odometerStart').value || (request?.odometerStart === undefined || request?.odometerStart === null ? '' : String(request.odometerStart));
            const odometerEndRaw = document.getElementById('odometerEnd').value;
            const odometerStart = odometerStartRaw === '' ? '' : Number(odometerStartRaw);
            const odometerEnd = odometerEndRaw === '' ? '' : Number(odometerEndRaw);
            if (odometerStart !== '' && odometerEnd !== '' && odometerEnd < odometerStart) {
                showAlert('dispatchAlert', 'Odometer End cannot be lower than Odometer Start.', 'danger');
                return;
            }

            const hasPendingRouteSelection = document.getElementById('routeDistrict').value && document.getElementById('routeBarangay').value;
            if (hasPendingRouteSelection) {
                addRouteStop();
            }
            const routeTaken = document.getElementById('routeTaken').value.trim() || (request ? routeText(request) : '');

            const dispatchLog = {
                id: uid('log'),
                scheduleId,
                timeOut: normalizeTimeValue(document.getElementById('timeOut').value),
                timeIn: normalizeTimeValue(document.getElementById('timeIn').value),
                fuelIssued: Number(document.getElementById('fuelIssued').value || 0),
                odometerStart,
                odometerEnd,
                routeDistrict: routeChainState[0]?.district || '',
                routeBarangay: routeChainState[0]?.barangay || '',
                routeChain: routeChainState.map(stop => ({ ...stop })),
                routeTaken,
                remarks: cleanInput(document.getElementById('dispatchRemarks').value),
                createdAt: new Date().toISOString()
            };
            state.dispatchLogs.unshift(dispatchLog);
            queueRecordUpsert(RECORD_TABLES.dispatchLogs, dispatchLog);
            logAudit('Trip Completed / Dispatch Saved', 'Dispatch Log', dispatchLog.id, `Dispatch log saved for ${request ? request.office : 'scheduled trip'}.`, { trackingNumber: request?.trackingNumber || '', route: routeTaken, fuelIssued: dispatchLog.fuelIssued, odometerStart, odometerEnd });

            if (schedule) {
                schedule.status = 'Completed';
                schedule.updatedAt = new Date().toISOString();
                queueRecordUpsert(RECORD_TABLES.schedules, schedule);
                if (request) {
                    request.status = 'Completed';
                    request.adminRemarks = request.adminRemarks || 'Trip completed from dispatch update.';
                    request.updatedAt = new Date().toISOString();
                    queueRecordUpsert(RECORD_TABLES.requests, request);
                    pushNotification('secondary', `${request.office} trip has been completed and updated by admin.`, 'info', request.id);
                }
            }

            renderAll();
            evt.target.reset();
            resetRouteChainBuilder();
            persistState('dispatchAlert', 'Quick trip update saved and schedule completed.', 'success');
        }

        function addVehicle(evt) {
            evt.preventDefault();
            const vehicleName = cleanInput(document.getElementById('vehicleName').value);
            const plateNo = cleanInput(document.getElementById('vehiclePlate').value).toUpperCase();
            if (!vehicleName || !plateNo) {
                showAlert('settingsAlert', 'Vehicle name and plate number are required.', 'danger');
                return;
            }
            if (!validateLguVehicleDuplicate(vehicleName, plateNo)) {
                setFieldValidationError('vehiclePlate', 'Duplicate plate number or vehicle name detected.');
                showAlert('settingsAlert', 'Duplicate vehicle detected. Vehicle name or plate number already exists.', 'danger');
                return;
            }
            clearFieldValidationError('vehiclePlate');
            const vehicleRecord = {
                id: uid('veh'),
                name: vehicleName,
                plateNo,
                type: document.getElementById('vehicleCategory').value
            };
            state.vehicles.push(vehicleRecord);
            queueRecordUpsert(RECORD_TABLES.vehicles, vehicleRecord);
            logAudit('Vehicle Added', 'Vehicle', vehicleRecord.id, `Vehicle added: ${vehicleRecord.name}.`, { plateNo: vehicleRecord.plateNo, type: vehicleRecord.type });
            renderAll();
            evt.target.reset();
            persistState('settingsAlert', 'Vehicle saved on this device.', 'success');
        }

        function addDriver(evt) {
            evt.preventDefault();
            const driver = cleanInput(document.getElementById('driverName').value);
            if (!driver) return;
            if (!validateLguDriverDuplicate(driver)) {
                setFieldValidationError('driverName', 'Duplicate driver name detected.');
                showAlert('settingsAlert', 'Duplicate driver detected. Driver already exists.', 'danger');
                return;
            }
            clearFieldValidationError('driverName');
            state.drivers.push(driver);
            queueRecordUpsert(RECORD_TABLES.drivers, normalizeDriverRecord(driver));
            logAudit('Driver Added', 'Driver', driver, `Driver added: ${driver}.`, {});
            renderAll();
            evt.target.reset();
            persistState('settingsAlert', 'Driver saved on this device.', 'success');
        }

        function deleteVehicle(id) {
            const vehicle = getVehicleById(id);
            if (!vehicle) {
                showAlert('settingsAlert', 'Vehicle not found or already deleted.', 'danger');
                renderAll();
                return;
            }

            const linkedSchedule = state.schedules.some(schedule => schedule.vehicleId === id && schedule.status !== 'Cancelled');
            if (linkedSchedule) {
                showAlert('settingsAlert', 'This vehicle is used by an active schedule. Cancel/delete the schedule first before deleting the vehicle.', 'danger');
                return;
            }

            const label = `${vehicle.name || 'Vehicle'}${vehicle.plateNo ? ' / ' + vehicle.plateNo : ''}`;
            if (!confirm(`Delete vehicle ${label}? This will be saved to team sync and audit log.`)) return;

            queueRecordDelete(RECORD_TABLES.vehicles, id);
            state.vehicles = state.vehicles.filter(item => item.id !== id);
            logAudit('Vehicle Deleted', 'Vehicle', id, `Vehicle deleted: ${label}.`, { plateNo: vehicle.plateNo || '', type: vehicle.type || '' });
            renderAll();
            persistState('settingsAlert', 'Vehicle deleted and saved to team sync.', 'success');
        }

        function deleteDriverByIndex(index) {
            const safeIndex = Number(index);
            if (!Number.isInteger(safeIndex) || safeIndex < 0 || safeIndex >= state.drivers.length) {
                showAlert('settingsAlert', 'Driver not found or already deleted.', 'danger');
                renderAll();
                return;
            }

            const driver = cleanInput(state.drivers[safeIndex]);
            if (!driver) return;

            const linkedSchedule = state.schedules.some(schedule => cleanInput(schedule.driver).toLowerCase() === driver.toLowerCase() && schedule.status !== 'Cancelled');
            if (linkedSchedule) {
                showAlert('settingsAlert', 'This driver is used by an active schedule. Cancel/delete the schedule first before deleting the driver.', 'danger');
                return;
            }

            if (!confirm(`Delete driver ${driver}? This will be saved to team sync and audit log.`)) return;

            state.drivers.splice(safeIndex, 1);
            queueRecordDelete(RECORD_TABLES.drivers, driver);
            logAudit('Driver Deleted', 'Driver', driver, `Driver deleted: ${driver}.`, {});
            renderAll();
            persistState('settingsAlert', 'Driver deleted and saved to team sync.', 'success');
        }

        function deleteRequest(id) {
            const linkedSchedule = state.schedules.some(s => s.requestId === id);
            if (linkedSchedule) {
                showAlert('approvalAlert', 'Cannot delete a request that is already scheduled.', 'danger');
                return;
            }
            const request = getRequestById(id);
            archiveDeletedRequestForExports(request, 'Request deleted before scheduling');
            logAudit('Request Deleted', 'Request', id, `Request deleted${request ? ' for ' + request.office : ''}. A retained export copy was created.`, { trackingNumber: request?.trackingNumber || '', exportCopyRetained: true });
            queueRecordDelete(RECORD_TABLES.requests, id);
            state.notifications
                .filter(n => n.requestId === id)
                .forEach(n => queueRecordDelete(RECORD_TABLES.notifications, n.id));
            state.requests = state.requests.filter(r => r.id !== id);
            state.notifications = state.notifications.filter(n => n.requestId !== id);
            renderAll();
            persistState('approvalAlert', 'Request deleted from this device. A copy remains in Excel and Google Sheets exports.', 'success');
        }

        function deleteSchedule(id) {
            const schedule = state.schedules.find(s => s.id === id);
            if (!schedule) {
                showAlert('scheduleAlert', 'Schedule not found or already deleted.', 'danger');
                return;
            }
            const request = getRequestById(schedule.requestId);
            const ticketLabel = request?.trackingNumber || id;
            const confirmed = confirm(`Delete schedule ${ticketLabel}? A retained export copy and audit record will be created.`);
            if (!confirmed) return;

            archiveDeletedReportRow(schedule, request, 'Schedule deleted from board');
            logAudit('Schedule Deleted', 'Schedule', id, `Schedule deleted${request ? ' for ' + request.office : ''}. A retained export copy was created.`, { trackingNumber: request?.trackingNumber || '', exportCopyRetained: true });
            state.dispatchLogs
                .filter(d => d.scheduleId === id)
                .forEach(d => queueRecordDelete(RECORD_TABLES.dispatchLogs, d.id));
            queueRecordDelete(RECORD_TABLES.schedules, id);
            state.dispatchLogs = state.dispatchLogs.filter(d => d.scheduleId !== id);
            state.schedules = state.schedules.filter(s => s.id !== id);
            if (request) {
                request.status = 'Cancelled';
                request.adminRemarks = 'Request cancelled after schedule deletion. Export copy retained.';
                queueRecordUpsert(RECORD_TABLES.requests, request);
            }
            renderAll();
            persistState('scheduleAlert', 'Schedule deleted. A copy remains in Excel and Google Sheets exports.', 'success');
        }

        function getNormalizedScheduleStatus(status) {
            const normalized = String(status || '').trim().toLowerCase().replace(/[-_]+/g, ' ');
            if (normalized === 'on going' || normalized === 'ongoing') return 'Ongoing';
            if (normalized === 'completed' || normalized === 'complete') return 'Completed';
            if (normalized === 'cancelled' || normalized === 'canceled') return 'Cancelled';
            return 'Ongoing';
        }

        function scheduleStatusOptionMarkup(currentStatus) {
            const current = getNormalizedScheduleStatus(currentStatus);
            const options = [
                { value: 'Ongoing', label: 'On-going' },
                { value: 'Completed', label: 'Completed' },
                { value: 'Cancelled', label: 'Cancelled' }
            ];
            return options.map(option => `<option value="${option.value}"${current === option.value ? ' selected' : ''}>${option.label}</option>`).join('');
        }

        function setScheduleStatus(id, status) {
            const schedule = state.schedules.find(s => s.id === id);
            if (!schedule) {
                showAlert('scheduleAlert', 'Schedule not found or already removed.', 'danger');
                renderAll();
                return;
            }

            const nextStatus = getNormalizedScheduleStatus(status);
            const previousStatus = getNormalizedScheduleStatus(schedule.status);
            if (previousStatus === nextStatus) {
                showAlert('scheduleAlert', `Schedule is already ${nextStatus}.`, 'info');
                renderAll();
                return;
            }

            schedule.status = nextStatus;
            schedule.updatedAt = new Date().toISOString();
            queueRecordUpsert(RECORD_TABLES.schedules, schedule);

            const request = getRequestById(schedule.requestId);
            if (request) {
                if (nextStatus === 'Cancelled') {
                    request.status = 'Cancelled';
                    request.adminRemarks = 'Request cancelled during scheduling.';
                } else if (nextStatus === 'Completed') {
                    request.status = 'Completed';
                    request.adminRemarks = request.adminRemarks || 'Trip completed from schedule board.';
                } else {
                    request.status = 'Scheduled';
                    if (request.adminRemarks === 'Request cancelled during scheduling.') {
                        request.adminRemarks = 'Approved and returned to on-going schedule.';
                    }
                }
                request.updatedAt = new Date().toISOString();
                queueRecordUpsert(RECORD_TABLES.requests, request);
            }

            logAudit('Schedule Status Updated', 'Schedule', id, `Schedule status changed from ${previousStatus} to ${nextStatus}.`, {
                trackingNumber: request?.trackingNumber || '',
                previousStatus,
                status: nextStatus
            });
            pushNotification('secondary', `${request?.office || 'A scheduled trip'} status is now ${nextStatus}.`, nextStatus === 'Cancelled' ? 'danger' : 'info', request?.id || null);
            renderAll();
            persistState('scheduleAlert', `Schedule status changed to ${nextStatus}.`, 'success');
        }


        function seedSampleData() {
            seedDefaults();
            if (state.requests.length || state.schedules.length) {
                showAlert('approvalAlert', 'Sample data was skipped because existing data is already present.', 'info');
                renderAll();
                return;
            }

            const today = new Date().toISOString().slice(0, 10);
            const req1 = {
                id: uid('req'), trackingNumber: generateTrackingNumber(), requestDate: today, requestTime: formatTimeInputValue(new Date()), office: 'CENRO', requestingOfficer: 'Maria Lopez', purpose: 'Waste Inspection',
                priority: 'Field Operation', dateNeeded: today, timeNeeded: '08:00', duration: 2, fromLocation: 'City Hall', toLocation: 'Brgy. Tanza', destination: '',
                passengers: 3, passengerNames: 'Team A', vehicleType: 'Pickup', deptApproval: 'Pending',
                dispatcherApproval: 'Pending', status: 'For Approval', adminRemarks: '', submittedByRole: 'secondary', createdAt: new Date().toISOString()
            };
            const req2 = {
                id: uid('req'), trackingNumber: generateTrackingNumber(), requestDate: today, requestTime: formatTimeInputValue(new Date()), office: 'CHO', requestingOfficer: 'Ana Santos', purpose: 'Medical Outreach',
                priority: 'Emergency', dateNeeded: today, timeNeeded: '09:00', duration: 3, fromLocation: 'City Health Office', toLocation: 'District Clinic', destination: '',
                passengers: 5, passengerNames: 'Nurses', vehicleType: 'Van', deptApproval: 'Approved',
                dispatcherApproval: 'Approved', status: 'Approved', adminRemarks: 'Approved for immediate scheduling.', submittedByRole: 'secondary', createdAt: new Date().toISOString()
            };
            const req3 = {
                id: uid('req'), trackingNumber: generateTrackingNumber(), requestDate: today, requestTime: formatTimeInputValue(new Date()), office: 'GSO', requestingOfficer: 'Pedro Reyes', purpose: 'Hauling',
                priority: 'Logistic', dateNeeded: today, timeNeeded: '10:00', duration: 4, fromLocation: 'GSO Compound', toLocation: 'Dump Site', destination: '',
                passengers: 2, passengerNames: 'Hauling Team', vehicleType: 'Truck', deptApproval: 'Approved',
                dispatcherApproval: 'Approved', status: 'Approved', adminRemarks: 'Approved and ready for dispatch preparation.', submittedByRole: 'secondary', createdAt: new Date().toISOString()
            };

            state.requests.push(req1, req2, req3);
            logAudit('Sample Data Loaded', 'System', 'sample-data', 'Sample workflow data loaded.', { requestCount: 3 });
            pushNotification('admin', `New request from ${req1.office} is waiting for approval.`, 'info', req1.id);
            pushNotification('secondary', `Request from ${req2.office} has been approved by admin.`, 'success', req2.id);

            const van = state.vehicles.find(v => v.type === 'Van');
            const truck = state.vehicles.find(v => v.type === 'Truck');
            state.schedules.push(
                { id: uid('sch'), requestId: req2.id, vehicleId: van ? van.id : state.vehicles[0].id, driver: 'Santos', status: 'Ongoing', createdAt: new Date().toISOString() },
                { id: uid('sch'), requestId: req3.id, vehicleId: truck ? truck.id : state.vehicles[0].id, driver: 'Reyes', status: 'Ongoing', createdAt: new Date().toISOString() }
            );
            syncAllRecordsToBackend('sample-data').catch(() => { });
            renderAll();
            persistState('approvalAlert', 'Sample workflow data loaded on this device.', 'success');
        }

        function renderRequests() {
            const container = document.getElementById('requestList');
            if (!container) return;

            const sorted = [...state.requests]
                .filter(r => r.status === 'For Approval')
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

            if (!sorted.length) {
                container.innerHTML = '<div class="empty-state">No pending requests.</div>';
                return;
            }

            container.innerHTML = sorted.slice(0, 10).map(r => `
        <div class="mini-item">
          <strong>${safeText(r.office)} - ${safeText(r.purpose)}</strong>
          <div>${priorityLabel(r.priority)} ${statusLabel(r.status)}</div>
          <div class="muted" style="margin-top: 6px;">${formatDate(r.dateNeeded)} • ${safeText(formatTimeNeededRange(r.timeNeeded, r.duration, r.requestTime))} • ${safeText(routeText(r))}</div>
          <div class="muted">Officer: ${safeText(r.requestingOfficer)} • Vehicle: ${safeText(r.vehicleType)}${r.manualDriverName ? ' • Driver: ' + safeText(r.manualDriverName) : ''}${r.manualVehicleName ? ' • Vehicle Name: ' + safeText(r.manualVehicleName) : ''}${r.manualPlateNo ? ' • Plate No.: ' + safeText(r.manualPlateNo) : ''}</div>
          <div class="inline-actions" style="margin-top: 10px;">
            <button class="btn btn-danger" onclick="deleteRequest('${escapeAttr(r.id)}')">Delete</button>
          </div>
        </div>
      `).join('');
        }

        function renderApprovalQueue() {
            const tbody = document.getElementById('approvalTableBody');
            const pending = [...state.requests]
                .filter(request => request.status === 'For Approval' && !state.schedules.some(schedule => schedule.requestId === request.id))
                .sort((a, b) => {
                    const priorityDiff = getPriorityRank(a.priority) - getPriorityRank(b.priority);
                    if (priorityDiff !== 0) return priorityDiff;
                    return new Date(`${a.dateNeeded}T${a.timeNeeded}`) - new Date(`${b.dateNeeded}T${b.timeNeeded}`);
                });
            if (!pending.length) {
                tbody.innerHTML = '<tr><td colspan="11"><div class="empty-state">No pending requests to approve.</div></td></tr>';
            } else {
                tbody.innerHTML = pending.map(r => `
          <tr>
            <td>${formatDate(r.requestDate || r.createdAt || r.dateNeeded)}</td>
            <td><strong>${firstValidTimeLabel(r.requestTime, r.timeNeeded, r.createdAt)}</strong></td>
            <td>${formatDate(r.dateNeeded)}<br><span class="muted">Needed: ${formatTimeNeededRange(r.timeNeeded, r.duration, r.requestTime || r.createdAt)}</span></td>
            <td>${safeText(r.office)}<br><span class="muted">${safeText(r.trackingNumber)}</span></td>
            <td>${safeText(r.requestingOfficer)}</td>
            <td>${safeText(routeText(r))}</td>
            <td>${safeText(r.vehicleType)}${r.passengers ? `<br><span class="muted">Passengers: ${safeText(r.passengers)}</span>` : ''}${r.passengerNames ? `<br><span class="muted">Names: ${safeText(r.passengerNames)}</span>` : ''}${r.manualDriverName ? `<br><span class="muted">Preferred Driver: ${safeText(r.manualDriverName)}</span>` : ''}${r.manualVehicleName ? `<br><span class="muted">Preferred Vehicle: ${safeText(r.manualVehicleName)}</span>` : ''}${r.manualPlateNo ? `<br><span class="muted">Preferred Plate: ${safeText(r.manualPlateNo)}</span>` : ''}</td>
            <td>${priorityLabel(r.priority)}</td>
            <td>${statusLabel(r.status)}</td>
            <td><input type="text" id="approvalRemark_${escapeAttr(r.id)}" placeholder="Add remarks or rejection reason" value="${escapeHtml(r.adminRemarks || '')}" /></td>
            <td>
              <div class="inline-actions">
                <button class="btn btn-success" onclick="approveRequest('${escapeAttr(r.id)}')">Approve</button>
                <button class="btn btn-danger" onclick="rejectRequest('${escapeAttr(r.id)}')">Reject</button>
                <button class="btn btn-secondary" onclick="deleteRequest('${escapeAttr(r.id)}')">Delete</button>
              </div>
            </td>
          </tr>
        `).join('');
            }
            const adminNotifications = state.notifications
                .filter(n => n.targetRole === 'admin')
                .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
            const list = document.getElementById('approvalNotificationList');
            const noteStatus = document.getElementById('approvalNotePageStatus');
            const notePrevBtn = document.getElementById('approvalNotePrevBtn');
            const noteNextBtn = document.getElementById('approvalNoteNextBtn');
            const notePageData = paginateItems(adminNotifications, approvalNotificationsPage, 10);
            approvalNotificationsPage = notePageData.page;

            if (list) {
                list.innerHTML = notePageData.items.length ? notePageData.items.map(note => {
                    const noteRequest = note.requestId ? getRequestById(note.requestId) : null;
                    const trackingLine = noteRequest ? `<br><span class="muted">Tracking No.: ${safeText(noteRequest.trackingNumber)}</span>` : '';
                    return `
            <div class="mini-item notification-item">
              <div>
                <strong>${safeText(note.message, '')}${trackingLine}</strong>
                <small>${formatDateTime(note.createdAt)}</small>
              </div>
              <span class="pill status-pending">${note.read ? 'Seen' : 'New'}</span>
            </div>
          `;
                }).join('') : '<div class="empty-state">No admin notifications.</div>';
            }
            if (noteStatus) noteStatus.textContent = `Page ${notePageData.page} of ${notePageData.totalPages}`;
            if (notePrevBtn) {
                notePrevBtn.disabled = notePageData.page <= 1;
                notePrevBtn.style.visibility = notePageData.totalPages > 1 ? 'visible' : 'hidden';
            }
            if (noteNextBtn) {
                noteNextBtn.disabled = notePageData.page >= notePageData.totalPages;
                noteNextBtn.style.visibility = notePageData.totalPages > 1 ? 'visible' : 'hidden';
            }
        }

        function renderScheduleOptions() {
            const requestSelect = document.getElementById('scheduleRequestId');
            const vehicleSelect = document.getElementById('scheduleVehicleId');
            const dispatchSelect = document.getElementById('dispatchScheduleId');
            const driverSelect = document.getElementById('scheduleDriver');

            const approvedUnscheduledRequests = state.requests
                .filter(r => r.status === 'Approved' && !state.schedules.some(s => s.requestId === r.id))
                .sort((a, b) => {
                    const priorityDiff = getPriorityRank(a.priority) - getPriorityRank(b.priority);
                    if (priorityDiff !== 0) return priorityDiff;
                    return new Date(`${a.dateNeeded}T${a.timeNeeded}`) - new Date(`${b.dateNeeded}T${b.timeNeeded}`);
                });
            requestSelect.innerHTML = approvedUnscheduledRequests.length
                ? approvedUnscheduledRequests.map(r => `<option value="${escapeAttr(r.id)}" data-date-needed="${escapeHtml(r.dateNeeded || '')}" data-time-needed="${escapeHtml(r.timeNeededRange || formatTimeNeededRange(r.timeNeeded, r.duration, r.requestTime))}">${safeText(r.office)} | ${formatDate(r.dateNeeded)} ${safeText(formatTimeNeededRange(r.timeNeeded, r.duration, r.requestTime))} | ${safeText(routeText(r))} | ${safeText(r.manualVehicleName || r.vehicleType)}</option>`).join('')
                : '<option value="">No approved requests ready for scheduling</option>';
            requestSelect.disabled = !approvedUnscheduledRequests.length;

            vehicleSelect.innerHTML = state.vehicles.length
                ? state.vehicles.map(v => `<option value="${escapeAttr(v.id)}">${safeText(v.name)} - ${safeText(v.plateNo)} (${safeText(v.type)})</option>`).join('')
                : '<option value="">No vehicles available</option>';
            vehicleSelect.disabled = !state.vehicles.length;

            const driverPool = [...new Set([
                ...state.drivers,
                ...approvedUnscheduledRequests.map(request => cleanInput(request.manualDriverName || '')).filter(Boolean)
            ])];
            driverSelect.innerHTML = driverPool.length
                ? driverPool.map(d => `<option value="${d}">${d}</option>`).join('')
                : '<option value="">No drivers available</option>';
            driverSelect.disabled = !driverPool.length;

            const loggableSchedules = state.schedules.filter(s => !state.dispatchLogs.some(d => d.scheduleId === s.id));
            dispatchSelect.innerHTML = loggableSchedules.length
                ? loggableSchedules.map(s => {
                    const req = getRequestById(s.requestId);
                    const veh = getVehicleById(s.vehicleId);
                    return `<option value="${escapeAttr(s.id)}">${req ? safeText(req.office) : '-'} | ${req ? safeText(routeText(req)) : '-'} | ${veh ? safeText(veh.plateNo) : '-'} | ${req ? safeText(req.dateNeeded) : '-'}</option>`;
                }).join('')
                : '<option value="">No schedules available</option>';
            dispatchSelect.disabled = !loggableSchedules.length;
            setDispatchOdometerStartFromSelectedSchedule(true);

            refreshScheduleAssignmentUi();
        }

        function renderScheduleTable() {
            const tbody = document.getElementById('scheduleTableBody');
            const scheduleSearch = (document.getElementById('scheduleSearch')?.value || '').trim().toLowerCase();
            const sorted = [...state.schedules]
                .sort((a, b) => {
                    const reqA = getRequestById(a.requestId);
                    const reqB = getRequestById(b.requestId);
                    const dtA = new Date(`${reqA?.dateNeeded || '1970-01-01'}T${reqA?.timeNeeded || '00:00'}`);
                    const dtB = new Date(`${reqB?.dateNeeded || '1970-01-01'}T${reqB?.timeNeeded || '00:00'}`);
                    return dtA - dtB;
                })
                .filter(schedule => {
                    if (!scheduleSearch) return true;
                    const req = getRequestById(schedule.requestId);
                    const veh = getVehicleById(schedule.vehicleId);
                    const haystack = [
                        req?.trackingNumber,
                        req?.office,
                        req?.purpose,
                        routeText(req),
                        veh?.name,
                        veh?.plateNo,
                        veh?.type,
                        schedule.driver,
                        schedule.status
                    ].filter(Boolean).join(' ').toLowerCase();
                    return haystack.includes(scheduleSearch);
                });
            if (!sorted.length) {
                tbody.innerHTML = `<tr><td colspan="10"><div class="empty-state">${scheduleSearch ? 'No schedules match your search.' : 'No schedules yet.'}</div></td></tr>`;
                return;
            }
            tbody.innerHTML = sorted.map(s => {
                const req = getRequestById(s.requestId);
                const veh = getVehicleById(s.vehicleId);
                if (!req) return '';
                const end = calculateEndTime(req.timeNeeded, req.duration);
                return `
          <tr>
            <td class="time-cell"><div class="time-date">${formatDate(req.dateNeeded)}</div><div class="time-range">${safeText(formatTimeSafe(req.timeNeeded))} to ${safeText(formatTimeSafe(end))}</div><div class="time-duration">${safeText(req.duration)} hr${req.duration === 1 ? '' : 's'}</div></td>
            <td>${veh ? safeText(veh.name) : '-'}</td>
            <td>${veh ? safeText(veh.plateNo) : '-'}</td>
            <td>${safeText(s.driver)}</td>
            <td>${safeText(req.office)}</td>
            <td>${safeText(routeText(req))}</td>
            <td>${safeText(req.purpose)}</td>
            <td>${priorityLabel(req.priority)}</td>
            <td>
              <span class="secondary-only hidden-by-role">${statusLabel(s.status)}</span>
              <select class="admin-only hidden-by-role schedule-status-select" aria-label="Update schedule status" onchange="setScheduleStatus('${escapeAttr(s.id)}', this.value)">
                ${scheduleStatusOptionMarkup(s.status)}
              </select>
            </td>
            <td class="admin-only hidden-by-role">
              <div class="schedule-action-group">
                <button class="btn btn-secondary" onclick="printTripTicket('${escapeAttr(s.id)}')">Print Ticket</button>
                <button class="btn btn-danger" onclick="deleteSchedule('${escapeAttr(s.id)}')">Delete</button>
              </div>
            </td>
          </tr>
        `;
            }).join('');
        }

        function renderDispatchLogs() {
            const container = document.getElementById('dispatchList');
            const status = document.getElementById('dispatchPageStatus');
            const prevBtn = document.getElementById('dispatchPrevBtn');
            const nextBtn = document.getElementById('dispatchNextBtn');
            if (!container || !status || !prevBtn || !nextBtn) return;

            if (!state.dispatchLogs.length) {
                container.innerHTML = '<div class="empty-state">No quick trip updates yet. Teams can still run fully from the schedule board.</div>';
                status.textContent = 'Page 1 of 1';
                prevBtn.disabled = true;
                nextBtn.disabled = true;
                prevBtn.style.visibility = 'hidden';
                nextBtn.style.visibility = 'hidden';
                return;
            }

            const sortedLogs = [...state.dispatchLogs].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
            const pageData = paginateItems(sortedLogs, dispatchEntriesPage, 10);
            dispatchEntriesPage = pageData.page;

            container.innerHTML = pageData.items.map(log => {
                const schedule = state.schedules.find(s => s.id === log.scheduleId);
                const req = schedule ? getRequestById(schedule.requestId) : null;
                const veh = schedule ? getVehicleById(schedule.vehicleId) : null;
                const hasDistance = log.odometerStart !== '' && log.odometerEnd !== '';
                const distance = hasDistance ? Number(log.odometerEnd) - Number(log.odometerStart) : null;
                return `
          <div class="mini-item">
            <strong>${req ? safeText(req.office) : '-'} - ${req ? safeText(routeText(req)) : '-'}</strong>
            <div class="muted">${veh ? safeText(veh.name + ' / ' + veh.plateNo) : '-'} • Driver: ${schedule ? safeText(schedule.driver) : '-'}</div>
            ${log.timeOut || log.timeIn ? `<div class="muted">Time Out/In: ${safeText(formatTimeSafe(log.timeOut))} - ${safeText(formatTimeSafe(log.timeIn))}</div>` : ''}
            ${hasDistance ? `<div class="muted">Odometer: ${safeText(log.odometerStart)} to ${safeText(log.odometerEnd)} (${safeText(distance)} km est.)</div>` : ''}
            ${Number(log.fuelIssued || 0) ? `<div class="muted">Fuel Issued: ${safeText(log.fuelIssued)} L</div>` : ''}
            <div class="muted">Route: ${safeText(log.routeTaken || (req ? routeText(req) : '-'))}</div>
            <div class="muted">Remarks: ${safeText(log.remarks)}</div>
          </div>
        `;
            }).join('');

            status.textContent = `Page ${pageData.page} of ${pageData.totalPages}`;
            prevBtn.disabled = pageData.page <= 1;
            nextBtn.disabled = pageData.page >= pageData.totalPages;
            prevBtn.style.visibility = pageData.totalPages > 1 ? 'visible' : 'hidden';
            nextBtn.style.visibility = pageData.totalPages > 1 ? 'visible' : 'hidden';
        }

        function renderVehiclesAndDrivers() {
            const vehicleList = document.getElementById('vehicleList');
            const driverList = document.getElementById('driverList');
            if (!vehicleList || !driverList) return;

            vehicleList.innerHTML = state.vehicles.length
                ? '<div class="mini-list">' + state.vehicles.map(v => {
                    const id = String(v.id || '').replace(/'/g, "\\'");
                    return `<div class="mini-item"><strong>${escapeHtml(v.name || '-')}</strong><span class="muted">${escapeHtml(v.plateNo || '-')} • ${escapeHtml(v.type || '-')}</span><div class="inline-actions" style="margin-top: 10px;"><button class="btn btn-danger" onclick="deleteVehicle('${id}')">Delete Vehicle</button></div></div>`;
                }).join('') + '</div>'
                : '<div class="empty-state">No vehicles yet.</div>';

            driverList.innerHTML = state.drivers.length
                ? '<div class="mini-list">' + state.drivers.map((d, index) => `<div class="mini-item"><strong>${escapeHtml(d || '-')}</strong><div class="inline-actions" style="margin-top: 10px;"><button class="btn btn-danger" onclick="deleteDriverByIndex(${index})">Delete Driver</button></div></div>`).join('') + '</div>'
                : '<div class="empty-state">No drivers yet.</div>';
        }

        function renderStats() {
            document.getElementById('statPending').textContent = state.requests.filter(r => r.status === 'For Approval').length;
            document.getElementById('statApproved').textContent = state.schedules.filter(s => s.status !== 'Cancelled').length;
            document.getElementById('statOngoing').textContent = state.schedules.filter(s => s.status === 'Ongoing').length;
            document.getElementById('statCompleted').textContent = state.schedules.filter(s => s.status === 'Completed').length;
        }

        function getFilteredSchedules() {
            const from = document.getElementById('reportDateFrom')?.value || '';
            const to = document.getElementById('reportDateTo')?.value || '';
            const status = document.getElementById('reportStatusFilter')?.value || 'all';
            const trackingFilter = (document.getElementById('reportTrackingFilter')?.value || '').trim().toLowerCase();
            const districtFilter = document.getElementById('reportDistrictFilter')?.value || '';
            const barangayFilter = document.getElementById('reportBarangayFilter')?.value || '';

            return [...state.schedules].filter(schedule => {
                const req = getRequestById(schedule.requestId);
                const log = getDispatchByScheduleId(schedule.id);
                if (!req) return false;

                if (from && req.dateNeeded < from) return false;
                if (to && req.dateNeeded > to) return false;
                if (status !== 'all' && schedule.status !== status) return false;
                if (trackingFilter && !String(req.trackingNumber || '').toLowerCase().includes(trackingFilter)) return false;
                if (districtFilter || barangayFilter) {
                    const routeValue = String(log?.routeTaken || routeText(req) || '');
                    if (districtFilter && !routeValue.includes(districtFilter)) return false;
                    if (barangayFilter && !routeValue.includes(barangayFilter)) return false;
                }

                return true;
            });
        }


        function paginateItems(items, page, pageSize = REPORT_LIST_PAGE_SIZE) {
            const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
            const safePage = Math.min(Math.max(1, page), totalPages);
            const start = (safePage - 1) * pageSize;
            return {
                items: items.slice(start, start + pageSize),
                page: safePage,
                totalPages
            };
        }

        function renderPagedMiniList(containerId, statusId, prevBtnId, nextBtnId, items, renderItem, currentPageValue, pageSetter) {
            const container = document.getElementById(containerId);
            const status = document.getElementById(statusId);
            const prevBtn = document.getElementById(prevBtnId);
            const nextBtn = document.getElementById(nextBtnId);
            if (!container || !status || !prevBtn || !nextBtn) return;

            const pageData = paginateItems(items, currentPageValue);
            pageSetter(pageData.page);

            container.innerHTML = pageData.items.length
                ? pageData.items.map(renderItem).join('')
                : '<div class="empty-state">No data available.</div>';

            status.textContent = `Page ${pageData.page} of ${pageData.totalPages}`;
            prevBtn.disabled = pageData.page <= 1;
            nextBtn.disabled = pageData.page >= pageData.totalPages;
            prevBtn.style.visibility = pageData.totalPages > 1 ? 'visible' : 'hidden';
            nextBtn.style.visibility = pageData.totalPages > 1 ? 'visible' : 'hidden';
        }

        function getReportDateKey(dateValue) {
            const parsed = parseDateValue(dateValue);
            return parsed ? formatIsoDate(parsed) : '';
        }

        function parseDateValue(dateValue) {
            if (!dateValue) return null;
            const raw = String(dateValue).trim();
            if (!raw) return null;
            const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00` : raw;
            const parsed = new Date(normalized);
            return Number.isNaN(parsed.getTime()) ? null : parsed;
        }

        function formatIsoDate(date) {
            if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const day = String(date.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        }

        function getManilaIsoDate(offsetDays = 0) {
            const base = new Date();
            base.setDate(base.getDate() + Number(offsetDays || 0));
            const parts = new Intl.DateTimeFormat('en-PH', {
                timeZone: 'Asia/Manila',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).formatToParts(base);
            const lookup = Object.fromEntries(parts.map(part => [part.type, part.value]));
            return `${lookup.year}-${lookup.month}-${lookup.day}`;
        }

        function getTripDayStatus(dateValue) {
            const dateKey = getReportDateKey(dateValue);
            if (!dateKey) return '-';
            const todayKey = getManilaIsoDate(0);
            const tomorrowKey = getManilaIsoDate(1);
            if (dateKey === todayKey) return 'Today';
            if (dateKey === tomorrowKey) return 'Next Day';
            if (dateKey < todayKey) return 'Past Date';
            return 'Upcoming';
        }

        function getWeekRangeForDate(dateValue) {
            const parsed = parseDateValue(dateValue);
            if (!parsed) return { start: '', end: '', label: '' };
            const weekStart = new Date(parsed);
            const day = weekStart.getDay();
            const diff = day === 0 ? -6 : 1 - day;
            weekStart.setDate(weekStart.getDate() + diff);
            const weekEnd = new Date(weekStart);
            weekEnd.setDate(weekEnd.getDate() + 6);
            const start = formatIsoDate(weekStart);
            const end = formatIsoDate(weekEnd);
            return {
                start,
                end,
                label: `${formatDate(start)} to ${formatDate(end)}`
            };
        }

        function getMonthKey(dateValue) {
            const iso = getReportDateKey(dateValue);
            return iso ? iso.slice(0, 7) : '';
        }

        function formatMonthLabel(monthKey) {
            if (!monthKey) return '-';
            const parsed = parseDateValue(`${monthKey}-01`);
            return parsed ? parsed.toLocaleDateString('en-PH', { month: 'long', year: 'numeric' }) : monthKey;
        }

        function roundForExport(value, decimals = 1) {
            const numeric = Number(value);
            if (!Number.isFinite(numeric)) return '';
            return Number(numeric.toFixed(decimals));
        }

        function getMostUsedVehicleFromUsage(vehicleUsage) {
            const entries = Object.entries(vehicleUsage || {});
            if (!entries.length) return '-';
            entries.sort((a, b) => {
                if (b[1] !== a[1]) return b[1] - a[1];
                return a[0].localeCompare(b[0]);
            });
            return entries[0][0] || '-';
        }

        function buildReportDetailRowFromRecords(schedule, req, options = {}) {
            if (!req) return null;
            const vehicle = schedule ? getVehicleById(schedule.vehicleId) : null;
            const log = schedule ? getDispatchByScheduleId(schedule.id) : null;
            const dateKey = getReportDateKey(req.dateNeeded || req.requestDate || options.dateNeeded || options.dateKey);
            const fuelLiters = Number(log?.fuelIssued ?? options.fuelLiters ?? 0);
            const odometerStart = log?.odometerStart ?? req.odometerStart ?? options.odometerStart ?? '';
            const odometerEnd = log?.odometerEnd ?? options.odometerEnd ?? '';
            const distanceKm = (odometerStart !== '' && odometerEnd !== '')
                ? Math.max(0, Number(odometerEnd || 0) - Number(odometerStart || 0))
                : Number(options.distanceKm || 0);
            const reportDateKey = getReportDateKey(req.requestDate || req.dateNeeded || options.requestDateKey || options.dateKey);
            const reportTimeValue = firstValidTimeValue(req.requestTime, req.timeNeeded, req.createdAt, options.timeKey);
            const timeNeededValue = firstValidTimeValue(req.timeNeeded, req.requestTime, req.createdAt, options.timeNeededKey);
            const vehicleName = options.vehicle || vehicle?.name || '-';
            const plateNo = options.plateNo || vehicle?.plateNo || '-';
            const statusValue = options.status || schedule?.status || req.status || '-';
            const actionValue = options.action || '';
            const requestDateTime = options.requestDateTime || `${req.dateNeeded || req.requestDate || ''}T${req.timeNeeded || req.requestTime || '00:00'}`;

            return {
                id: options.id || '',
                scheduleId: schedule?.id || options.scheduleId || '',
                requestId: req.id || options.requestId || '',
                trackingNumber: req.trackingNumber || '-',
                dateKey,
                requestDateKey: reportDateKey || dateKey || '',
                dateLabel: reportDateKey ? formatDate(reportDateKey) : (dateKey ? formatDate(dateKey) : '-'),
                timeKey: reportTimeValue,
                timeLabel: firstValidTimeLabel(reportTimeValue, timeNeededValue, req.createdAt),
                dateNeededKey: dateKey || '',
                dateNeededLabel: dateKey ? formatDate(dateKey) : '-',
                timeNeededKey: timeNeededValue,
                timeNeededLabel: req.timeNeededRange || formatTimeNeededRange(timeNeededValue, req.duration, reportTimeValue || req.createdAt),
                durationHours: Number(req.duration || 0),
                tripDayStatus: getTripDayStatus(req.dateNeeded || req.requestDate),
                office: req.office || '-',
                requestingOfficer: req.requestingOfficer || '-',
                vehicle: vehicleName,
                plateNo,
                vehicleDisplay: vehicleName !== '-' || plateNo !== '-' ? `${vehicleName} (${plateNo})` : '-',
                driver: options.driver || schedule?.driver || req.manualDriverName || '-',
                route: options.route || routeText(req),
                priority: req.priority || '-',
                status: statusValue,
                fuelLiters,
                odometerStart,
                odometerEnd,
                distanceKm,
                remarks: log?.remarks || options.remarks || '',
                requestDateTime,
                action: actionValue,
                archived: !!options.archived,
                deletedAt: options.deletedAt || ''
            };
        }

        function getFilteredDeletedExportRows() {
            const from = document.getElementById('reportDateFrom')?.value || '';
            const to = document.getElementById('reportDateTo')?.value || '';
            const status = document.getElementById('reportStatusFilter')?.value || 'all';
            const trackingFilter = (document.getElementById('reportTrackingFilter')?.value || '').trim().toLowerCase();
            const districtFilter = document.getElementById('reportDistrictFilter')?.value || '';
            const barangayFilter = document.getElementById('reportBarangayFilter')?.value || '';

            return [...(Array.isArray(state.deletedExportRows) ? state.deletedExportRows : [])].filter(row => {
                const dateKey = row.dateNeededKey || row.dateKey || row.requestDateKey || '';
                if (from && dateKey && dateKey < from) return false;
                if (to && dateKey && dateKey > to) return false;
                if (status !== 'all' && row.status !== status) return false;
                if (trackingFilter && !String(row.trackingNumber || '').toLowerCase().includes(trackingFilter)) return false;
                const routeValue = String(row.route || '');
                if (districtFilter && !routeValue.includes(districtFilter)) return false;
                if (barangayFilter && !routeValue.includes(barangayFilter)) return false;
                return true;
            });
        }

        function archiveDeletedReportRow(schedule, request, reason = 'Deleted from system') {
            if (!Array.isArray(state.deletedExportRows)) state.deletedExportRows = [];
            const row = buildReportDetailRowFromRecords(schedule, request, {
                id: uid('deleted_export'),
                status: 'Deleted',
                action: reason,
                archived: true,
                deletedAt: new Date().toISOString(),
                scheduleId: schedule?.id || '',
                requestId: request?.id || ''
            });
            if (!row) return null;
            row.sourceScheduleId = schedule?.id || '';
            row.sourceRequestId = request?.id || '';
            state.deletedExportRows.unshift(row);
            if (state.deletedExportRows.length > 3000) state.deletedExportRows = state.deletedExportRows.slice(0, 3000);
            queueRecordUpsert(RECORD_TABLES.deletedExportRows, row);
            return row;
        }

        function archiveDeletedRequestForExports(request, reason = 'Request Deleted Before Scheduling') {
            if (!request) return null;
            return archiveDeletedReportRow(null, request, reason);
        }

        function getReportDetailRows(options = {}) {
            const statusFilter = document.getElementById('reportStatusFilter')?.value || 'all';
            const includeDeleted = options.includeDeleted === true || statusFilter === 'Deleted';
            const activeRows = getFilteredSchedules()
                .map(schedule => buildReportDetailRowFromRecords(schedule, getRequestById(schedule.requestId)))
                .filter(Boolean)
                .filter(row => String(row.status || '').toLowerCase() !== 'deleted');
            const archivedRows = includeDeleted
                ? getFilteredDeletedExportRows().map(row => ({ ...row, archived: true }))
                : [];
            return [...activeRows, ...archivedRows]
                .sort((a, b) => String(b.requestDateTime || b.deletedAt || '').localeCompare(String(a.requestDateTime || a.deletedAt || '')));
        }

        function aggregateReportRows(detailRows, granularity) {
            const groups = new Map();

            detailRows.forEach(row => {
                if (!row?.dateKey) return;

                let groupKey = row.dateKey;
                let periodLabel = row.dateLabel;
                let sortKey = row.dateKey;

                if (granularity === 'weekly') {
                    const weekRange = getWeekRangeForDate(row.dateKey);
                    groupKey = weekRange.start;
                    periodLabel = weekRange.label;
                    sortKey = weekRange.start;
                } else if (granularity === 'monthly') {
                    groupKey = getMonthKey(row.dateKey);
                    periodLabel = formatMonthLabel(groupKey);
                    sortKey = `${groupKey}-01`;
                }

                if (!groups.has(groupKey)) {
                    groups.set(groupKey, {
                        key: groupKey,
                        periodLabel,
                        sortKey,
                        trips: 0,
                        completed: 0,
                        ongoing: 0,
                        cancelled: 0,
                        fuelLiters: 0,
                        distanceKm: 0,
                        vehicles: new Set(),
                        offices: new Set(),
                        vehicleUsage: {}
                    });
                }

                const entry = groups.get(groupKey);
                entry.trips += 1;
                const normalizedStatus = String(row.status || '').toLowerCase();
                if (normalizedStatus === 'completed') entry.completed += 1;
                if (normalizedStatus === 'ongoing') entry.ongoing += 1;
                if (normalizedStatus === 'cancelled') entry.cancelled += 1;
                entry.fuelLiters += Number(row.fuelLiters || 0);
                entry.distanceKm += Number(row.distanceKm || 0);
                if (row.vehicleDisplay && row.vehicleDisplay !== '-') {
                    entry.vehicles.add(row.vehicleDisplay);
                    entry.vehicleUsage[row.vehicleDisplay] = (entry.vehicleUsage[row.vehicleDisplay] || 0) + 1;
                }
                if (row.office && row.office !== '-') entry.offices.add(row.office);
            });

            return [...groups.values()]
                .map(entry => ({
                    periodLabel: entry.periodLabel,
                    sortKey: entry.sortKey,
                    trips: entry.trips,
                    completed: entry.completed,
                    ongoing: entry.ongoing,
                    cancelled: entry.cancelled,
                    fuelLiters: roundForExport(entry.fuelLiters, 1) || 0,
                    distanceKm: roundForExport(entry.distanceKm, 1) || 0,
                    vehiclesUsed: entry.vehicles.size,
                    officesServed: entry.offices.size,
                    mostUsedVehicle: getMostUsedVehicleFromUsage(entry.vehicleUsage)
                }))
                .sort((a, b) => String(b.sortKey).localeCompare(String(a.sortKey)));
        }

        function renderSummaryTableRows(tbodyId, summaryRows, emptyMessage = 'No summary data available for the selected filter.') {
            const tbody = document.getElementById(tbodyId);
            if (!tbody) return;
            if (!summaryRows.length) {
                tbody.innerHTML = `<tr><td colspan="10"><div class="empty-state">${emptyMessage}</div></td></tr>`;
                return;
            }
            tbody.innerHTML = summaryRows.map(row => `
        <tr>
          <td>${row.periodLabel}</td>
          <td>${row.trips}</td>
          <td>${row.completed}</td>
          <td>${row.ongoing}</td>
          <td>${row.cancelled}</td>
          <td>${Number(row.fuelLiters || 0).toFixed(1)}</td>
          <td>${Number(row.distanceKm || 0).toFixed(1)}</td>
          <td>${row.vehiclesUsed}</td>
          <td>${row.officesServed}</td>
          <td>${row.mostUsedVehicle || '-'}</td>
        </tr>
      `).join('');
        }

        function getReportExportData(batchId = getCurrentDisplayBatchId()) {
            const detailRows = getReportDetailRows();
            const dailySummaryRows = aggregateReportRows(detailRows, 'daily');
            const weeklySummaryRows = aggregateReportRows(detailRows, 'weekly');
            const monthlySummaryRows = aggregateReportRows(detailRows, 'monthly');

            const detailHeaders = [
                'Batch ID',
                'Tracking No.',
                'Date',
                'Time',
                'Date Needed',
                'Time Needed',
                'Trip Day',
                'Office',
                'Requesting Officer',
                'Vehicle',
                'Plate Number',
                'Driver',
                'Route',
                'Priority',
                'Status',
                'Fuel',
                'Odometer Start',
                'Odometer End',
                'Odometer Distance',
                'Action'
            ];

            const buildDetailSheetRows = rows => rows.map(row => ({
                'Batch ID': batchId,
                'Tracking No.': row.trackingNumber || '-',
                'Date': row.requestDateLabel || row.dateLabel || row.requestDateKey || '',
                'Time': formatTimeForSheet(row.timeLabel, row.timeKey, row.timeNeededLabel, row.timeNeededKey, row.requestDateTime),
                'Date Needed': row.dateNeededLabel || row.dateNeededKey || '',
                'Time Needed': formatTimeNeededRangeForSheet(row.timeNeededKey || row.timeNeededLabel, row.durationHours, row.timeKey || row.timeLabel || row.requestDateTime),
                'Trip Day': row.tripDayStatus || '',
                'Office': row.office,
                'Requesting Officer': row.requestingOfficer,
                'Vehicle': row.vehicle,
                'Plate Number': row.plateNo,
                'Driver': row.driver,
                'Route': row.route,
                'Priority': row.priority,
                'Status': row.status,
                'Fuel': roundForExport(row.fuelLiters, 1),
                'Odometer Start': row.odometerStart === '' ? '' : Number(row.odometerStart),
                'Odometer End': row.odometerEnd === '' ? '' : Number(row.odometerEnd),
                'Odometer Distance': roundForExport(row.distanceKm, 1),
                'Action': row.action || (row.archived ? 'Deleted copy retained for export' : '')
            }));

            const getPeriodSortKey = (row, granularity) => {
                if (granularity === 'weekly') return getWeekRangeForDate(row.dateKey).start || row.dateKey || '';
                if (granularity === 'monthly') return getMonthKey(row.dateKey) || '';
                return row.dateKey || '';
            };

            const buildPeriodDetailSheetRows = (rows, granularity) => buildDetailSheetRows(
                [...rows].sort((a, b) => {
                    const periodDiff = String(getPeriodSortKey(b, granularity)).localeCompare(String(getPeriodSortKey(a, granularity)));
                    if (periodDiff !== 0) return periodDiff;
                    return String(b.requestDateTime).localeCompare(String(a.requestDateTime));
                })
            );

            const toValues = (headers, rows) => [headers, ...rows.map(row => headers.map(header => row[header] ?? ''))];

            const detailSheetRows = buildDetailSheetRows(detailRows);
            const auditSheet = getAuditExportSheet();

            const sheets = [
                {
                    sheetName: 'Detailed Summary',
                    writeMode: 'upsert',
                    headers: detailHeaders,
                    rows: detailSheetRows,
                    values: toValues(detailHeaders, detailSheetRows)
                },
                buildSummaryExportSheet('Daily Summary', dailySummaryRows),
                buildSummaryExportSheet('Weekly Summary', weeklySummaryRows),
                buildSummaryExportSheet('Monthly Summary', monthlySummaryRows),
                ...buildReportChartSheets({ detailRows, dailySummaryRows, weeklySummaryRows, monthlySummaryRows }),
                auditSheet
            ];

            return {
                detailRows,
                dailySummaryRows,
                weeklySummaryRows,
                monthlySummaryRows,
                sheets
            };
        }

        function renderReports() {
            updateBackendSettingsPanel();
            const reportData = getReportExportData();
            const totalTrips = reportData.detailRows.length;
            const fuel = reportData.detailRows.reduce((sum, row) => sum + Number(row.fuelLiters || 0), 0);
            const usageMap = {};
            reportData.detailRows.forEach(row => {
                if (row.vehicleDisplay && row.vehicleDisplay !== '-') {
                    usageMap[row.vehicleDisplay] = (usageMap[row.vehicleDisplay] || 0) + 1;
                }
            });
            const mostUsedVehicle = getMostUsedVehicleFromUsage(usageMap);
            const idleVehicles = state.vehicles
                .filter(vehicle => !usageMap[`${vehicle.name} (${vehicle.plateNo})`])
                .map(vehicle => `${vehicle.name} (${vehicle.plateNo})`);

            document.getElementById('reportTrips').textContent = totalTrips;
            document.getElementById('reportFuel').textContent = fuel.toFixed(1);
            document.getElementById('reportMostUsed').textContent = mostUsedVehicle;

            renderPagedMiniList(
                'reportIdle',
                'idlePageStatus',
                'idlePrevBtn',
                'idleNextBtn',
                idleVehicles,
                item => `<div class="mini-item"><strong>${item}</strong></div>`,
                idleVehiclesPage,
                page => { idleVehiclesPage = page; }
            );

            const priorityCounts = {
                'Emergency': 0,
                'Field Operation': 0,
                'Logistic': 0,
                'Routine': 0,
                'Administrative Support': 0
            };
            reportData.detailRows.forEach(row => {
                if (Object.prototype.hasOwnProperty.call(priorityCounts, row.priority)) priorityCounts[row.priority] += 1;
            });
            const prioritySummaryItems = [
                { label: 'Emergency', count: priorityCounts['Emergency'] },
                { label: 'Field Operation', count: priorityCounts['Field Operation'] },
                { label: 'Logistic', count: priorityCounts['Logistic'] },
                { label: 'Routine', count: priorityCounts['Routine'] },
                { label: 'Administrative Support', count: priorityCounts['Administrative Support'] }
            ];
            renderPagedMiniList(
                'prioritySummary',
                'priorityPageStatus',
                'priorityPrevBtn',
                'priorityNextBtn',
                prioritySummaryItems,
                item => `<div class="mini-item"><strong>${item.label}</strong><span class="muted">${item.count} request(s)</span></div>`,
                prioritySummaryPage,
                page => { prioritySummaryPage = page; }
            );

            const vehicleSummaryEl = document.getElementById('vehicleSummary');
            vehicleSummaryEl.innerHTML = state.vehicles.length
                ? state.vehicles.map(vehicle => {
                    const displayName = `${vehicle.name} (${vehicle.plateNo})`;
                    return `<div class="mini-item"><strong>${displayName}</strong><span class="muted">${usageMap[displayName] || 0} trip(s)</span></div>`;
                }).join('')
                : '<div class="empty-state">No vehicles available.</div>';

            renderSummaryTableRows('dailySummaryTableBody', reportData.dailySummaryRows, 'No daily summary data available for the selected filter.');
            renderSummaryTableRows('weeklySummaryTableBody', reportData.weeklySummaryRows, 'No weekly summary data available for the selected filter.');
            renderSummaryTableRows('monthlySummaryTableBody', reportData.monthlySummaryRows, 'No monthly summary data available for the selected filter.');

            const summaryTableBody = document.getElementById('summaryReportTableBody');
            if (!summaryTableBody) return;
            const detailPageStatus = document.getElementById('detailPageStatus');
            const detailPrevBtn = document.getElementById('detailPrevBtn');
            const detailNextBtn = document.getElementById('detailNextBtn');
            const detailPageData = paginateItems(reportData.detailRows, detailSummaryPage);
            detailSummaryPage = detailPageData.page;

            if (!reportData.detailRows.length) {
                summaryTableBody.innerHTML = '<tr><td colspan="20"><div class="empty-state">No report data available for the selected filter.</div></td></tr>';
                if (detailPageStatus) detailPageStatus.textContent = 'Page 1 of 1';
                if (detailPrevBtn) {
                    detailPrevBtn.disabled = true;
                    detailPrevBtn.style.visibility = 'hidden';
                }
                if (detailNextBtn) {
                    detailNextBtn.disabled = true;
                    detailNextBtn.style.visibility = 'hidden';
                }
                return;
            }

            summaryTableBody.innerHTML = detailPageData.items.map(row => `
        <tr>
          <td>${getCurrentDisplayBatchId()}</td>
          <td>${row.trackingNumber || '-'}</td>
          <td>${row.dateLabel}</td>
          <td>${row.timeLabel}</td>
          <td>${row.dateNeededLabel}</td>
          <td>${row.timeNeededLabel}</td>
          <td>${row.tripDayStatus}</td>
          <td>${row.office}</td>
          <td>${row.requestingOfficer}</td>
          <td>${row.vehicle}</td>
          <td>${row.plateNo}</td>
          <td>${row.driver}</td>
          <td>${row.route}</td>
          <td>${priorityLabel(row.priority)}</td>
          <td>${statusLabel(row.status)}</td>
          <td>${Number(row.fuelLiters || 0).toFixed(1)}</td>
          <td>${row.odometerStart === '' ? '-' : row.odometerStart}</td>
          <td>${row.odometerEnd === '' ? '-' : row.odometerEnd}</td>
          <td>${row.distanceKm ? `${row.distanceKm} km` : '-'}</td>
          <td>${row.archived ? '<span class="pill status-rejected">Archived Copy</span>' : `<button class="btn btn-danger" onclick="deleteSchedule('${row.scheduleId}')">Delete</button>`}</td>
        </tr>
      `).join('');

            if (detailPageStatus) detailPageStatus.textContent = `Page ${detailPageData.page} of ${detailPageData.totalPages}`;
            if (detailPrevBtn) {
                detailPrevBtn.disabled = detailPageData.page <= 1;
                detailPrevBtn.style.visibility = detailPageData.totalPages > 1 ? 'visible' : 'hidden';
            }
            if (detailNextBtn) {
                detailNextBtn.disabled = detailPageData.page >= detailPageData.totalPages;
                detailNextBtn.style.visibility = detailPageData.totalPages > 1 ? 'visible' : 'hidden';
            }
        }


        function formatAuditDetails(details) {
            if (!details) return '-';
            if (typeof details === 'string') return details || '-';
            try {
                const compact = Object.entries(details)
                    .filter(([key, value]) => value !== '' && value != null)
                    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
                    .join(' | ');
                return compact || '-';
            } catch (err) {
                return '-';
            }
        }

        function logAudit(action, targetType = '', targetId = '', summary = '', details = {}) {
            if (!Array.isArray(state.auditLogs)) state.auditLogs = [];
            const safeDetails = details && typeof details === 'object' ? deepSanitize(details) : cleanInput(details);
            const auditRecord = {
                id: uid('audit'),
                createdAt: new Date().toISOString(),
                actorRole: state.currentRole === 'admin' ? 'Admin' : 'Requester',
                actorLabel: state.currentRole === 'admin' ? 'Admin User' : 'Requester User',
                action: cleanInput(action),
                targetType: cleanInput(targetType),
                targetId: cleanInput(targetId),
                trackingNumber: cleanInput(details?.trackingNumber || ''),
                summary: cleanInput(summary),
                details: safeDetails
            };
            state.auditLogs.unshift(auditRecord);
            queueRecordUpsert(RECORD_TABLES.auditLogs, auditRecord);

            if (state.auditLogs.length > 2000) {
                state.auditLogs = state.auditLogs.slice(0, 2000);
            }

            return auditRecord;
        }

        function getFilteredAuditLogs() {
            const search = (document.getElementById('auditSearch')?.value || '').trim().toLowerCase();
            return [...(Array.isArray(state.auditLogs) ? state.auditLogs : [])]
                .filter(log => {
                    if (!search) return true;
                    const haystack = [
                        log.createdAt,
                        log.actorRole,
                        log.actorLabel,
                        log.action,
                        log.targetType,
                        log.targetId,
                        log.trackingNumber,
                        log.summary,
                        formatAuditDetails(log.details)
                    ].filter(Boolean).join(' ').toLowerCase();
                    return haystack.includes(search);
                })
                .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        }

        function archiveDeletedAuditLog(log, reason = 'Deleted from accountability view') {
            if (!log) return null;
            if (!Array.isArray(state.deletedAuditLogs)) state.deletedAuditLogs = [];
            const archived = {
                ...deepSanitize(log),
                id: uid('deleted_audit'),
                originalAuditId: log.id || '',
                deletedAt: new Date().toISOString(),
                deletionReason: cleanInput(reason)
            };
            state.deletedAuditLogs.unshift(archived);
            if (state.deletedAuditLogs.length > 3000) state.deletedAuditLogs = state.deletedAuditLogs.slice(0, 3000);
            queueRecordUpsert(RECORD_TABLES.deletedAuditLogs, archived);
            return archived;
        }

        function deleteAuditLog(id) {
            const log = (state.auditLogs || []).find(item => item.id === id);
            if (!log) return;
            if (!confirm('Delete this accountability row from the visible audit log? A copy will remain in Excel and Google Sheets exports.')) return;
            archiveDeletedAuditLog(log, 'Single accountability row deleted');
            queueRecordDelete(RECORD_TABLES.auditLogs, id);
            state.auditLogs = state.auditLogs.filter(item => item.id !== id);
            renderAuditLog();
            persistState('auditAlert', 'Accountability row deleted from view. Export copy retained.', 'success');
        }

        function deleteVisibleAuditLogs() {
            const pageData = paginateItems(getFilteredAuditLogs(), auditLogPage);
            if (!pageData.items.length) {
                showAlert('auditAlert', 'No accountability rows on this page to delete.', 'info');
                return;
            }
            if (!confirm(`Delete the ${pageData.items.length} accountability row(s) shown on this page? Export copies will be retained.`)) return;
            const ids = new Set(pageData.items.map(log => log.id));
            pageData.items.forEach(log => archiveDeletedAuditLog(log, 'Current accountability page deleted'));
            pageData.items.forEach(log => queueRecordDelete(RECORD_TABLES.auditLogs, log.id));
            state.auditLogs = state.auditLogs.filter(log => !ids.has(log.id));
            renderAuditLog();
            persistState('auditAlert', 'Current accountability page deleted from view. Export copies retained.', 'success');
        }

        function renderAuditLog() {
            const tbody = document.getElementById('auditLogTableBody');
            if (!tbody) return;

            const logs = getFilteredAuditLogs();
            const pageData = paginateItems(logs, auditLogPage);
            auditLogPage = pageData.page;
            const pageStatus = document.getElementById('auditPageStatus');
            const prevBtn = document.getElementById('auditPrevBtn');
            const nextBtn = document.getElementById('auditNextBtn');
            const deletePageBtn = document.getElementById('deleteVisibleAuditBtn');

            if (!logs.length) {
                tbody.innerHTML = '<tr><td colspan="8"><div class="empty-state">No audit records yet.</div></td></tr>';
                if (pageStatus) pageStatus.textContent = 'Page 1 of 1';
                if (prevBtn) prevBtn.disabled = true;
                if (nextBtn) nextBtn.disabled = true;
                if (deletePageBtn) deletePageBtn.disabled = true;
                return;
            }

            tbody.innerHTML = pageData.items.map(log => `
        <tr>
          <td>${formatDateTime(log.createdAt)}</td>
          <td>${escapeHtml(log.actorLabel || log.actorRole || '-')}<br><span class="muted">${escapeHtml(log.actorRole || '-')}</span></td>
          <td><strong>${escapeHtml(log.action || '-')}</strong></td>
          <td>${escapeHtml(log.targetType || '-')}<br><span class="muted">${escapeHtml(log.targetId || '-')}</span></td>
          <td>${escapeHtml(log.trackingNumber || '-')}</td>
          <td>${escapeHtml(log.summary || '-')}</td>
          <td>${escapeHtml(formatAuditDetails(log.details))}</td>
          <td class="audit-action-col"><button type="button" class="btn btn-danger" onclick="deleteAuditLog('${log.id}')">Delete</button></td>
        </tr>
      `).join('');

            if (pageStatus) pageStatus.textContent = `Page ${pageData.page} of ${pageData.totalPages} • ${logs.length} record(s)`;
            if (prevBtn) {
                prevBtn.disabled = pageData.page <= 1;
                prevBtn.style.visibility = pageData.totalPages > 1 ? 'visible' : 'hidden';
            }
            if (nextBtn) {
                nextBtn.disabled = pageData.page >= pageData.totalPages;
                nextBtn.style.visibility = pageData.totalPages > 1 ? 'visible' : 'hidden';
            }
            if (deletePageBtn) deletePageBtn.disabled = !pageData.items.length;
        }

        function getAuditExportSheet() {
            const headers = ['Record State', 'Date / Time', 'Actor', 'Role', 'Action', 'Target Type', 'Target ID', 'Tracking No.', 'Summary', 'Details', 'Deleted At', 'Deletion Reason'];
            const activeRows = [...(Array.isArray(state.auditLogs) ? state.auditLogs : [])]
                .map(log => ({ ...log, recordState: 'Active', deletedAt: '', deletionReason: '' }));
            const deletedRows = [...(Array.isArray(state.deletedAuditLogs) ? state.deletedAuditLogs : [])]
                .map(log => ({ ...log, recordState: 'Deleted Copy' }));
            const rows = [...activeRows, ...deletedRows]
                .sort((a, b) => new Date(b.createdAt || b.deletedAt || 0) - new Date(a.createdAt || a.deletedAt || 0))
                .map(log => ({
                    'Record State': log.recordState || 'Active',
                    'Date / Time': log.createdAt || '',
                    'Actor': log.actorLabel || '',
                    'Role': log.actorRole || '',
                    'Action': log.action || '',
                    'Target Type': log.targetType || '',
                    'Target ID': log.targetId || log.originalAuditId || '',
                    'Tracking No.': log.trackingNumber || '',
                    'Summary': log.summary || '',
                    'Details': formatAuditDetails(log.details),
                    'Deleted At': log.deletedAt || '',
                    'Deletion Reason': log.deletionReason || ''
                }));
            return {
                sheetName: 'Audit Log',
                headers,
                rows,
                values: [headers, ...rows.map(row => headers.map(header => row[header] ?? ''))]
            };
        }

        function printAuditLog() {
            document.body.classList.add('print-audit');
            const previousTab = document.querySelector('.tab-pane.active')?.id || 'audit';
            switchTab('audit');
            const cleanup = () => {
                document.body.classList.remove('print-audit');
                if (previousTab && previousTab !== 'audit') switchTab(previousTab);
                window.removeEventListener('afterprint', cleanup);
            };
            window.addEventListener('afterprint', cleanup);
            setTimeout(() => window.print(), 80);
        }

        function exportAuditLogCsv() {
            const sheet = getAuditExportSheet();
            if (!sheet.rows.length) {
                showAlert('auditAlert', 'No audit records available to export.', 'info');
                return;
            }
            const csv = sheet.values.map(row => row.map(cell => `"${String(cell == null ? '' : cell).replace(/"/g, '""')}"`).join(',')).join('\n');
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `vehicle_audit_log_${new Date().toISOString().slice(0, 10)}.csv`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
            logAudit('Audit CSV Exported', 'Audit Log', 'audit', 'Audit log exported as CSV.', { rowCount: sheet.rows.length });
            persistState('auditAlert', 'Audit CSV exported and recorded in the audit log.', 'success');
        }

        function printTripTicket(scheduleId) {
            const schedule = state.schedules.find(item => item.id === scheduleId);
            if (!schedule) {
                alert('Schedule not found.');
                return;
            }

            const request = getRequestById(schedule.requestId);
            const vehicle = getVehicleById(schedule.vehicleId);
            const dispatch = getDispatchByScheduleId(schedule.id);
            if (!request) {
                alert('Linked request not found.');
                return;
            }

            const end = calculateEndTime(request.timeNeeded, request.duration);
            const ticketNo = request.trackingNumber || schedule.id;
            const route = routeText(request);
            const passengerNames = request.passengerNames || '-';
            const requestOdometerStart = request.odometerStart === undefined || request.odometerStart === null || request.odometerStart === '' ? '' : request.odometerStart;
            const odometerTicketText = dispatch
                ? `${dispatch.odometerStart || requestOdometerStart || '-'} to ${dispatch.odometerEnd || '-'}`
                : (requestOdometerStart === '' ? 'To be filled after trip' : `${requestOdometerStart} to be completed after trip`);
            const printWindow = window.open('', '_blank');
            if (!printWindow) {
                alert('Popup was blocked. Please allow popups to print the trip ticket.');
                return;
            }

            const ticketHtml = `<!DOCTYPE html>
<html>
<head>
  <title>Trip Ticket ${escapeHtml(ticketNo)}</title>
  <style>
    body { font-family: Arial, Helvetica, sans-serif; color: #111827; margin: 28px; }
    .ticket { border: 2px solid #111827; padding: 24px; max-width: 900px; margin: 0 auto; }
    .header { text-align: center; border-bottom: 2px solid #111827; padding-bottom: 14px; margin-bottom: 18px; }
    .header h1 { margin: 4px 0; font-size: 22px; text-transform: uppercase; }
    .header p { margin: 3px 0; font-size: 13px; }
    .ticket-no { display: inline-block; border: 1px solid #111827; padding: 8px 12px; margin-top: 10px; font-weight: 700; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 18px; margin-bottom: 16px; }
    .field { border-bottom: 1px solid #9ca3af; padding: 8px 0; min-height: 42px; }
    .label { display: block; font-size: 11px; color: #4b5563; text-transform: uppercase; font-weight: 700; letter-spacing: 0.05em; }
    .value { display: block; margin-top: 4px; font-size: 15px; font-weight: 600; }
    .wide { grid-column: 1 / -1; }
    .signatures { display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; margin-top: 34px; text-align: center; }
    .sig-line { border-top: 1px solid #111827; padding-top: 8px; min-height: 48px; font-size: 12px; font-weight: 700; }
    .note { margin-top: 20px; font-size: 11px; color: #4b5563; line-height: 1.4; }
    @media print { button { display: none; } body { margin: 0; } .ticket { border-width: 1px; } }
  </style>
</head>
<body>
  <button onclick="window.print()" style="margin-bottom: 16px; padding: 10px 14px; font-weight: 700;">Print Trip Ticket</button>
  <div class="ticket">
    <div class="header">
      <p>Republic of the Philippines</p>
      <h1>LGU Iloilo City Vehicle Trip Ticket</h1>
      <p>Vehicle Scheduling and Dispatch Authorization</p>
      <div class="ticket-no">Tracking No.: ${escapeHtml(ticketNo)}</div>
    </div>
    <div class="grid">
      <div class="field"><span class="label">Requesting Office</span><span class="value">${escapeHtml(request.office || '-')}</span></div>
      <div class="field"><span class="label">Requesting Officer</span><span class="value">${escapeHtml(request.requestingOfficer || '-')}</span></div>
      <div class="field"><span class="label">Date Needed</span><span class="value">${escapeHtml(formatDate(request.dateNeeded))}</span></div>
      <div class="field"><span class="label">Trip Time</span><span class="value">${escapeHtml(formatTimeSafe(request.timeNeeded))} to ${escapeHtml(formatTimeSafe(end))}</span></div>
      <div class="field"><span class="label">Vehicle</span><span class="value">${escapeHtml(vehicle ? vehicle.name : '-')}</span></div>
      <div class="field"><span class="label">Plate Number</span><span class="value">${escapeHtml(vehicle ? vehicle.plateNo : '-')}</span></div>
      <div class="field"><span class="label">Driver</span><span class="value">${escapeHtml(schedule.driver || '-')}</span></div>
      <div class="field"><span class="label">Priority / Status</span><span class="value">${escapeHtml(request.priority || '-')} / ${escapeHtml(schedule.status || '-')}</span></div>
      <div class="field wide"><span class="label">Purpose</span><span class="value">${escapeHtml(request.purpose || '-')}</span></div>
      <div class="field wide"><span class="label">Route</span><span class="value">${escapeHtml(route || '-')}</span></div>
      <div class="field"><span class="label">No. of Passengers</span><span class="value">${escapeHtml(request.passengers || '-')}</span></div>
      <div class="field"><span class="label">Passenger Names</span><span class="value">${escapeHtml(passengerNames)}</span></div>
      <div class="field"><span class="label">Fuel Issued</span><span class="value">${escapeHtml(dispatch ? `${dispatch.fuelIssued || 0} L` : 'To be filled after trip')}</span></div>
      <div class="field"><span class="label">Odometer</span><span class="value">${escapeHtml(odometerTicketText)}</span></div>
    </div>
    <div class="signatures">
      <div class="sig-line">Requested By</div>
      <div class="sig-line">Approved By</div>
      <div class="sig-line">Driver</div>
    </div>
    <div class="note">Generated by the LGU Vehicle Scheduling System on ${escapeHtml(formatDateTime(new Date().toISOString()))}. This printed ticket should be validated according to the office's official signing and filing policy.</div>
  </div>
</body>
</html>`;

            printWindow.document.open();
            printWindow.document.write(ticketHtml);
            printWindow.document.close();
            logAudit('Trip Ticket Printed', 'Schedule', schedule.id, `Trip ticket printed for ${request.office}.`, {
                trackingNumber: request.trackingNumber || '',
                vehicle: vehicle ? `${vehicle.name} ${vehicle.plateNo}` : '',
                driver: schedule.driver || '',
                route
            });
            persistState(null, '', 'success');
        }

        function renderNotifications() {
            const pendingAdminCount = state.requests.filter(r => r.status === 'For Approval').length;
            document.getElementById('sidebarApprovalBadge').textContent = pendingAdminCount;
            const roleNote = document.getElementById('roleNote');
            if (roleNote) {
                roleNote.textContent = state.currentRole === 'admin'
                    ? 'Admin role active. You can approve, schedule, dispatch, manage reports, and maintain fleet records.'
                    : 'Requester role active. Submit requests and monitor the live schedule board in real time.';
            }
        }

        function applyRoleVisibility() {
            document.querySelectorAll('[data-role-scope]').forEach(btn => {
                const allowed = btn.dataset.roleScope;
                btn.style.display = (allowed === 'all' || allowed === state.currentRole) ? '' : 'none';
            });
            document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden-by-role', state.currentRole !== 'admin'));
            document.querySelectorAll('.secondary-only').forEach(el => el.classList.toggle('hidden-by-role', state.currentRole !== 'secondary'));
            const activeTab = document.querySelector('.tab-pane.active')?.id || 'requests';
            const currentTabBtn = document.querySelector(`.nav-btn[data-tab="${activeTab}"]`);
            if (!currentTabBtn || currentTabBtn.style.display === 'none') {
                switchTab(state.currentRole === 'admin' ? 'approvals' : 'schedule', { skipRender: true });
            }
            document.querySelectorAll('.role-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.role === state.currentRole));
        }


        /***** ARCHIVE & BACKUP SYSTEM *****/
        function getBackupArchive() {
            try {
                const rows = JSON.parse(localStorage.getItem(BACKUP_ARCHIVE_KEY) || '[]');
                return Array.isArray(rows) ? rows : [];
            } catch (err) {
                return [];
            }
        }

        function saveBackupArchive(backups) {
            const safeBackups = Array.isArray(backups) ? backups : [];
            localStorage.setItem(BACKUP_ARCHIVE_KEY, JSON.stringify(safeBackups));
        }

        function getManilaPeriodKey(type, date = new Date()) {
            const dayKey = getManilaDateKey(date);
            if (type === 'yearly') return dayKey.slice(0, 4);
            if (type === 'monthly') return dayKey.slice(0, 7);
            return dayKey;
        }

        function getBackupCounts(payload) {
            const safePayload = normalizeStatePayload(payload || {});
            return {
                requests: safePayload.requests.length,
                schedules: safePayload.schedules.length,
                dispatchLogs: safePayload.dispatchLogs.length,
                vehicles: safePayload.vehicles.length,
                drivers: safePayload.drivers.length,
                notifications: safePayload.notifications.length,
                auditLogs: safePayload.auditLogs.length
            };
        }

        function getBackupRecordCount(counts) {
            return Object.values(counts || {}).reduce((sum, value) => sum + Number(value || 0), 0);
        }

        function formatBytes(bytes) {
            const size = Number(bytes || 0);
            if (size >= 1024 * 1024) return (size / (1024 * 1024)).toFixed(2) + ' MB';
            if (size >= 1024) return (size / 1024).toFixed(1) + ' KB';
            return size + ' B';
        }

        function pruneBackups(backups) {
            const grouped = {};
            (Array.isArray(backups) ? backups : []).forEach(backup => {
                const type = backup.type || 'manual';
                if (!grouped[type]) grouped[type] = [];
                grouped[type].push(backup);
            });

            return Object.keys(grouped).flatMap(type => {
                const limit = BACKUP_RETENTION_LIMITS[type] || BACKUP_RETENTION_LIMITS.manual;
                return grouped[type]
                    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
                    .slice(0, limit);
            }).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        }

        function buildBackupRecord(type = 'manual', reason = 'Manual backup') {
            const payload = snapshotStatePayload();
            const stateJson = JSON.stringify(payload);
            const now = new Date();
            const periodKey = getManilaPeriodKey(type, now);
            const counts = getBackupCounts(payload);
            const createdAt = now.toISOString();
            return {
                id: uid('backup'),
                type,
                periodKey,
                reason: cleanInput(reason) || 'Backup created',
                createdAt,
                label: `${type.toUpperCase()} ${periodKey}`,
                counts,
                recordCount: getBackupRecordCount(counts),
                sizeBytes: stateJson.length,
                appVersion: 'LGU Ops v9.8 Drive Backup',
                state: payload
            };
        }

        function createBackup(type = 'manual', reason = 'Manual backup', options = {}) {
            const backup = buildBackupRecord(type, reason);
            let backups = getBackupArchive();

            if (type !== 'manual' && type !== 'safety') {
                backups = backups.filter(item => !(item.type === type && item.periodKey === backup.periodKey));
            }

            backups.unshift(backup);
            backups = pruneBackups(backups);
            saveBackupArchive(backups);

            if (!options.silent) {
                logAudit('Backup Created', 'Archive', backup.id, `${backup.label} backup created.`, {
                    type: backup.type,
                    period: backup.periodKey,
                    records: backup.recordCount,
                    size: backup.sizeBytes
                });
                renderBackupArchive();
                showAlert('archiveAlert', `${backup.label} backup created successfully.`, 'success');
            }

            return backup;
        }

        function ensureAutomaticBackups() {
            const backups = getBackupArchive();
            const now = new Date();
            const needed = ['daily', 'monthly', 'yearly'].filter(type => {
                const periodKey = getManilaPeriodKey(type, now);
                return !backups.some(item => item.type === type && item.periodKey === periodKey);
            });

            if (!needed.length) return [];
            const created = needed.map(type => createBackup(type, `Automatic ${type} backup`, { silent: true }));
            // Disabled in the Firebase-primary build to prevent automatic Apps Script / Google Drive calls.
            // Use the Archive buttons manually if you still want to save backups to Google Drive.
            // saveBackupsToGoogleDrive(created, { silent: true, source: 'automatic' });
            return created;
        }

        function getLatestBackupOfType(type) {
            return getBackupArchive()
                .filter(item => item.type === type)
                .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0] || null;
        }

        function downloadJsonFile(filename, data) {
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
        }

        function downloadBackupJson(backupId) {
            const backup = getBackupArchive().find(item => item.id === backupId);
            if (!backup) {
                showAlert('archiveAlert', 'Backup not found.', 'danger');
                return;
            }
            downloadJsonFile(`vehicle_backup_${backup.type}_${backup.periodKey}_${backup.id}.json`, backup);
            logAudit('Backup JSON Downloaded', 'Archive', backup.id, 'Backup JSON file downloaded.', { type: backup.type, period: backup.periodKey });
            persistState('archiveAlert', 'Backup JSON downloaded.', 'success');
        }

        function exportFullDataJson() {
            const backup = createBackup('manual', 'Full JSON export safety backup', { silent: true });
            const payload = {
                exportedAt: new Date().toISOString(),
                exportType: 'Full System JSON',
                appName: 'LGU Iloilo City Team Vehicle Scheduling System',
                state: snapshotStatePayload(),
                backupInventory: getBackupArchive().map(item => ({
                    id: item.id,
                    type: item.type,
                    periodKey: item.periodKey,
                    reason: item.reason,
                    createdAt: item.createdAt,
                    counts: item.counts,
                    recordCount: item.recordCount,
                    sizeBytes: item.sizeBytes
                }))
            };
            downloadJsonFile(`vehicle_full_backup_${getManilaDateKey()}_${backup.id}.json`, payload);
            logAudit('Full JSON Backup Exported', 'Archive', backup.id, 'Full system data exported as JSON.', { backupId: backup.id });
            persistState('archiveAlert', 'Full JSON backup exported.', 'success');
        }

        function objectsToSheet(sheetName, rows, preferredHeaders = []) {
            const safeRows = Array.isArray(rows) ? rows : [];
            const discoveredHeaders = [];
            safeRows.forEach(row => {
                if (!row || typeof row !== 'object') return;
                Object.keys(row).forEach(key => {
                    if (!discoveredHeaders.includes(key)) discoveredHeaders.push(key);
                });
            });
            const headers = [...preferredHeaders, ...discoveredHeaders.filter(header => !preferredHeaders.includes(header))];
            const values = [headers, ...safeRows.map(row => headers.map(header => {
                const value = row ? row[header] : '';
                if (Array.isArray(value) || (value && typeof value === 'object')) return JSON.stringify(value);
                return value == null ? '' : value;
            }))];
            return { sheetName, headers, rows: safeRows, values };
        }

        function buildFullDataExportSheets() {
            const backupInventory = getBackupArchive().map(backup => ({
                id: backup.id,
                type: backup.type,
                periodKey: backup.periodKey,
                reason: backup.reason,
                createdAt: backup.createdAt,
                recordCount: backup.recordCount,
                sizeBytes: backup.sizeBytes,
                requests: backup.counts?.requests || 0,
                schedules: backup.counts?.schedules || 0,
                dispatchLogs: backup.counts?.dispatchLogs || 0,
                vehicles: backup.counts?.vehicles || 0,
                drivers: backup.counts?.drivers || 0,
                auditLogs: backup.counts?.auditLogs || 0
            }));

            return [
                objectsToSheet('Requests', state.requests, ['id', 'trackingNumber', 'requestDate', 'requestTime', 'office', 'requestingOfficer', 'purpose', 'priority', 'dateNeeded', 'timeNeeded', 'timeNeededRange', 'status']),
                objectsToSheet('Schedules', state.schedules, ['id', 'requestId', 'vehicleId', 'driver', 'status', 'assignMode', 'createdAt']),
                objectsToSheet('Dispatch Logs', state.dispatchLogs, ['id', 'scheduleId', 'timeOut', 'timeIn', 'fuelIssued', 'odometerStart', 'odometerEnd', 'routeTaken', 'remarks', 'createdAt']),
                objectsToSheet('Vehicles', state.vehicles, ['id', 'name', 'plateNo', 'type']),
                objectsToSheet('Drivers', state.drivers.map((name, index) => ({ id: index + 1, name })), ['id', 'name']),
                objectsToSheet('Notifications', state.notifications, ['id', 'targetRole', 'message', 'type', 'requestId', 'createdAt', 'read']),
                getAuditExportSheet(),
                objectsToSheet('Backup Inventory', backupInventory, ['id', 'type', 'periodKey', 'reason', 'createdAt', 'recordCount', 'sizeBytes', 'requests', 'schedules', 'dispatchLogs', 'vehicles', 'drivers', 'auditLogs'])
            ];
        }

        function exportFullDataExcel() {
            const backup = createBackup('manual', 'Full Excel export safety backup', { silent: true });
            setButtonLoading('exportFullExcelBtn', true);
            setTimeout(() => {
                const sheets = buildFullDataExportSheets();
                const files = buildWorkbookFiles(sheets, 'Full System Backup');
                const blob = createZip(files);
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `vehicle_full_backup_${getManilaDateKey()}_${backup.id}.xlsx`;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                URL.revokeObjectURL(url);
                logAudit('Full Excel Backup Exported', 'Archive', backup.id, 'Full system data exported as Excel workbook.', { backupId: backup.id, sheetCount: sheets.length });
                persistState('archiveAlert', 'Full Excel backup exported.', 'success');
                setButtonLoading('exportFullExcelBtn', false, 'Export Full Excel');
            }, 100);
        }

        function restoreBackup(backupId) {
            const backup = getBackupArchive().find(item => item.id === backupId);
            if (!backup || !backup.state) {
                showAlert('archiveAlert', 'Backup not found or backup data is invalid.', 'danger');
                return;
            }

            if (!confirm(`Restore ${backup.label || backup.type} backup from ${formatDateTime(backup.createdAt)}? Current data will be replaced, but a safety backup will be created first.`)) return;

            const safetyBackup = createBackup('safety', `Safety backup before restoring ${backup.id}`, { silent: true });
            applyRemoteStatePayload(backup.state);
            state.currentRole = 'admin';
            logAudit('Backup Restored', 'Archive', backup.id, 'System state restored from backup.', {
                restoredBackupId: backup.id,
                restoredType: backup.type,
                restoredPeriod: backup.periodKey,
                safetyBackupId: safetyBackup.id
            });
            renderAll();
            persistState('archiveAlert', 'Backup restored successfully. A safety backup was created before restore.', 'success');
        }

        function deleteBackup(backupId) {
            const backup = getBackupArchive().find(item => item.id === backupId);
            if (!backup) {
                showAlert('archiveAlert', 'Backup not found.', 'danger');
                return;
            }
            if (!confirm(`Delete backup ${backup.label || backup.id}? This cannot be undone.`)) return;
            saveBackupArchive(getBackupArchive().filter(item => item.id !== backupId));
            logAudit('Backup Deleted', 'Archive', backupId, 'Backup deleted from local archive.', { type: backup.type, period: backup.periodKey });
            renderBackupArchive();
            persistState('archiveAlert', 'Backup deleted.', 'success');
        }

        function renderBackupArchive() {
            const statusContainer = document.getElementById('backupStatusCards');
            const tbody = document.getElementById('backupTableBody');
            const search = (document.getElementById('backupSearch')?.value || '').trim().toLowerCase();
            if (!statusContainer || !tbody) return;

            const statusTypes = ['daily', 'monthly', 'yearly'];
            const policyCard = `<div class="mini-item backup-policy-card"><strong>Backup Retention Policy</strong><span class="muted">Daily backups are retained for 30 days. Monthly backups are retained for 12 months. Yearly backups are retained for 5 years. Manual backups are retained unless deleted by an authorized administrator. A safety backup is created before every restore.</span></div>`;
            statusContainer.innerHTML = policyCard + statusTypes.map(type => {
                const latest = getLatestBackupOfType(type);
                const limit = BACKUP_RETENTION_LIMITS[type];
                const policyLabel = type === 'daily' ? `${limit} days` : type === 'monthly' ? `${limit} months` : `${limit} years`;
                return `<div class="mini-item"><strong>${type.charAt(0).toUpperCase() + type.slice(1)} Backup</strong><span class="muted">Retention: ${policyLabel}. ${latest ? `Latest: ${formatDateTime(latest.createdAt)} • ${latest.periodKey} • ${latest.recordCount || 0} records` : 'No backup created yet.'}</span></div>`;
            }).join('');

            let backups = getBackupArchive().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
            if (search) {
                backups = backups.filter(backup => [
                    backup.type,
                    backup.periodKey,
                    backup.reason,
                    backup.createdAt,
                    backup.label,
                    backup.id
                ].filter(Boolean).join(' ').toLowerCase().includes(search));
            }

            if (!backups.length) {
                tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state">No backups found.</div></td></tr>';
                return;
            }

            tbody.innerHTML = backups.map(backup => {
                const counts = backup.counts || {};
                const records = `Req ${counts.requests || 0} • Sch ${counts.schedules || 0} • Logs ${counts.dispatchLogs || 0} • Audit ${counts.auditLogs || 0}`;
                return `
          <tr>
            <td>${formatDateTime(backup.createdAt)}</td>
            <td><span class="pill status-approved">${escapeHtml(String(backup.type || 'manual').toUpperCase())}</span></td>
            <td>${escapeHtml(backup.periodKey || '-')}</td>
            <td>${escapeHtml(backup.reason || '-')}</td>
            <td>${records}</td>
            <td>${formatBytes(backup.sizeBytes)}</td>
            <td>
              <div class="inline-actions">
                <button class="btn btn-success" onclick="restoreBackup('${backup.id}')">Restore</button>
                <button class="btn btn-secondary" onclick="downloadBackupJson('${backup.id}')">JSON</button>
                <button class="btn btn-danger" onclick="deleteBackup('${backup.id}')">Delete</button>
              </div>
            </td>
          </tr>
        `;
            }).join('');
        }


        let driveBackupInventory = [];

        function getDriveBackupFolderId() {
            return extractSpreadsheetId(GOOGLE_DRIVE_FOLDER_URL);
        }

        async function saveBackupToGoogleDrive(backup, options = {}) {
            if (!backup || !backup.state) {
                if (!options.silent) showAlert('archiveAlert', 'No valid backup selected for Google Drive upload.', 'danger');
                return null;
            }

            const replaceSamePeriod = backup.type !== 'manual' && backup.type !== 'safety';
            const result = await gsPromise('saveDriveBackup', {
                backup,
                folderId: getDriveBackupFolderId(),
                replaceSamePeriod
            });

            if (!options.silent) {
                logAudit('Backup Saved to Google Drive', 'Archive', backup.id, 'Backup JSON saved to Google Drive.', {
                    type: backup.type,
                    period: backup.periodKey,
                    fileId: result?.backup?.fileId || '',
                    fileUrl: result?.backup?.url || ''
                });
                persistState('archiveAlert', 'Backup saved to Google Drive.', 'success');
            }

            return result;
        }

        async function saveBackupsToGoogleDrive(backups, options = {}) {
            const safeBackups = Array.isArray(backups) ? backups.filter(Boolean) : [];
            if (!safeBackups.length) {
                if (!options.silent) showAlert('archiveAlert', 'No local backups available to save to Google Drive.', 'info');
                return [];
            }

            const results = [];
            for (const backup of safeBackups) {
                try {
                    const result = await saveBackupToGoogleDrive(backup, { silent: true });
                    if (result) results.push(result);
                } catch (err) {
                    if (!options.silent) {
                        showAlert('archiveAlert', 'Some backups could not be saved to Google Drive: ' + (err.message || String(err)), 'danger');
                    }
                    break;
                }
            }

            if (!options.silent) {
                logAudit('Backups Synced to Google Drive', 'Archive', 'drive-backups', `${results.length} backup file(s) saved to Google Drive.`, {
                    requested: safeBackups.length,
                    saved: results.length
                });
                showAlert('archiveAlert', `${results.length} backup file(s) saved to Google Drive.`, results.length ? 'success' : 'danger');
                await refreshDriveBackups(false);
                persistState(null, '', 'success');
            }

            return results;
        }

        async function saveLatestLocalBackupToDrive() {
            setButtonLoading('saveLatestDriveBackupBtn', true);
            try {
                let backups = getBackupArchive().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
                if (!backups.length) {
                    createBackup('manual', 'Manual backup before Google Drive upload', { silent: true });
                    backups = getBackupArchive().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
                }
                await saveBackupsToGoogleDrive(backups.slice(0, 1), { silent: false, source: 'latest' });
            } catch (err) {
                showAlert('archiveAlert', 'Google Drive backup failed: ' + (err.message || String(err)), 'danger');
            } finally {
                setButtonLoading('saveLatestDriveBackupBtn', false, 'Save Latest to Drive');
            }
        }

        async function syncLocalBackupsToDrive() {
            setButtonLoading('syncDriveBackupsBtn', true);
            try {
                const backups = getBackupArchive().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
                await saveBackupsToGoogleDrive(backups, { silent: false, source: 'manual-sync' });
            } catch (err) {
                showAlert('archiveAlert', 'Drive sync failed: ' + (err.message || String(err)), 'danger');
            } finally {
                setButtonLoading('syncDriveBackupsBtn', false, 'Sync Local Backups to Drive');
            }
        }

        async function refreshDriveBackups(showMessage = true) {
            const statusEl = document.getElementById('driveBackupStatus');
            const tbody = document.getElementById('driveBackupTableBody');
            if (statusEl) statusEl.textContent = 'Loading Drive backups...';
            if (tbody) tbody.innerHTML = '<tr><td colspan="5"><div class="empty-state">Loading Google Drive backups...</div></td></tr>';

            try {
                const result = await gsPromise('listDriveBackups', {
                    folderId: getDriveBackupFolderId(),
                    limit: 200
                });
                driveBackupInventory = Array.isArray(result.backups) ? result.backups : [];
                renderDriveBackupArchive(driveBackupInventory);
                if (statusEl) statusEl.textContent = `${driveBackupInventory.length} Drive backup file(s) found.`;
                if (showMessage) showAlert('archiveAlert', 'Google Drive backup inventory refreshed.', 'success');
                return driveBackupInventory;
            } catch (err) {
                if (statusEl) statusEl.textContent = 'Drive backups unavailable.';
                if (tbody) tbody.innerHTML = `<tr><td colspan="5"><div class="empty-state">Could not load Google Drive backups. ${escapeHtml(err.message || String(err))}</div></td></tr>`;
                if (showMessage) showAlert('archiveAlert', 'Could not load Drive backups: ' + (err.message || String(err)), 'danger');
                return [];
            }
        }

        function renderDriveBackupArchive(backups = driveBackupInventory) {
            const tbody = document.getElementById('driveBackupTableBody');
            if (!tbody) return;
            const safeBackups = Array.isArray(backups) ? backups : [];

            if (!safeBackups.length) {
                tbody.innerHTML = '<tr><td colspan="5"><div class="empty-state">No Google Drive backups loaded yet.</div></td></tr>';
                return;
            }

            tbody.innerHTML = safeBackups.map(file => `
        <tr>
          <td>${formatDateTime(file.updatedAt || file.createdAt)}</td>
          <td>${escapeHtml(file.name || '-')}</td>
          <td>${formatBytes(file.sizeBytes || 0)}</td>
          <td>${file.url ? `<a href="${file.url}" target="_blank" rel="noopener">Open in Drive</a>` : '-'}</td>
          <td>
            <div class="inline-actions">
              <button class="btn btn-success" onclick="restoreDriveBackup('${file.fileId}')">Restore</button>
              <button class="btn btn-secondary" onclick="downloadDriveBackupJson('${file.fileId}')">JSON</button>
              <button class="btn btn-danger" onclick="deleteDriveBackupFile('${file.fileId}')">Delete</button>
            </div>
          </td>
        </tr>
      `).join('');
        }

        async function getDriveBackupByFileId(fileId) {
            const result = await gsPromise('getDriveBackup', { fileId });
            return result && result.backup ? result.backup : null;
        }

        async function downloadDriveBackupJson(fileId) {
            try {
                const backup = await getDriveBackupByFileId(fileId);
                if (!backup) throw new Error('Drive backup data was empty.');
                downloadJsonFile(`drive_backup_${fileId}.json`, backup);
                logAudit('Drive Backup JSON Downloaded', 'Archive', fileId, 'Google Drive backup JSON downloaded.', {});
                persistState('archiveAlert', 'Drive backup JSON downloaded.', 'success');
            } catch (err) {
                showAlert('archiveAlert', 'Could not download Drive backup: ' + (err.message || String(err)), 'danger');
            }
        }

        async function restoreDriveBackup(fileId) {
            if (!confirm('Restore this Google Drive backup? Current local data will be replaced after a safety backup is created.')) return;

            try {
                const backup = await getDriveBackupByFileId(fileId);
                if (!backup || !backup.state) throw new Error('Drive backup has no restorable state.');

                const safetyBackup = createBackup('safety', `Safety backup before restoring Drive file ${fileId}`, { silent: true });
                applyRemoteStatePayload(backup.state);
                state.currentRole = 'admin';
                logAudit('Drive Backup Restored', 'Archive', fileId, 'System state restored from Google Drive backup.', {
                    fileId,
                    backupId: backup.id || '',
                    safetyBackupId: safetyBackup.id
                });
                renderAll();
                persistState('archiveAlert', 'Google Drive backup restored successfully. A safety backup was created first.', 'success');
            } catch (err) {
                showAlert('archiveAlert', 'Could not restore Drive backup: ' + (err.message || String(err)), 'danger');
            }
        }

        async function deleteDriveBackupFile(fileId) {
            if (!confirm('Move this Google Drive backup file to Trash?')) return;

            try {
                await gsPromise('deleteDriveBackup', { fileId });
                logAudit('Drive Backup Deleted', 'Archive', fileId, 'Google Drive backup file moved to Trash.', {});
                await refreshDriveBackups(false);
                persistState('archiveAlert', 'Drive backup moved to Trash.', 'success');
            } catch (err) {
                showAlert('archiveAlert', 'Could not delete Drive backup: ' + (err.message || String(err)), 'danger');
            }
        }


        function getActiveTabId() {
            return document.querySelector('.tab-pane.active')?.id || 'schedule';
        }

        function renderActiveTab(tabId = getActiveTabId()) {
            switch (tabId) {
                case 'requests':
                    renderRequests();
                    break;
                case 'approvals':
                    renderApprovalQueue();
                    break;
                case 'schedule':
                    renderScheduleOptions();
                    renderScheduleTable();
                    break;
                case 'dispatch':
                    renderDispatchLogs();
                    break;
                case 'settings':
                    renderVehiclesAndDrivers();
                    break;
                case 'reports':
                    renderReports();
                    break;
                case 'audit':
                    renderAuditLog();
                    break;
                case 'archive':
                    renderBackupArchive();
                    renderDriveBackupArchive();
                    break;
                default:
                    renderScheduleOptions();
                    renderScheduleTable();
            }
        }



        /***** LGU DASHBOARD CHARTS *****/
        let lguStatusChart = null;
        let lguPriorityChart = null;
        let lguVehicleUsageChart = null;
        let lguDashboardChartSignature = '';

        function getCountByStatus() {
            return {
                Pending: state.requests.filter(r => r.status === 'For Approval' || r.status === 'Pending').length,
                Scheduled: state.schedules.filter(s => getNormalizedScheduleStatus(s.status) === 'Scheduled').length,
                Ongoing: state.schedules.filter(s => getNormalizedScheduleStatus(s.status) === 'Ongoing').length,
                Completed: state.schedules.filter(s => getNormalizedScheduleStatus(s.status) === 'Completed').length,
                Cancelled: state.schedules.filter(s => getNormalizedScheduleStatus(s.status) === 'Cancelled').length
            };
        }

        function getCountByPriority() {
            return state.requests.reduce((acc, request) => {
                const key = request.priority || 'Unspecified';
                acc[key] = (acc[key] || 0) + 1;
                return acc;
            }, {});
        }

        function getVehicleUsageCounts() {
            return state.schedules.reduce((acc, schedule) => {
                const vehicle = getVehicleById(schedule.vehicleId);
                const key = vehicle ? `${vehicle.name} (${vehicle.plateNo})` : 'Unassigned';
                acc[key] = (acc[key] || 0) + 1;
                return acc;
            }, {});
        }

        function upsertChart(existingChart, canvasId, config) {
            const canvas = document.getElementById(canvasId);
            if (!canvas || typeof Chart === 'undefined') return existingChart;
            if (existingChart) existingChart.destroy();
            return new Chart(canvas, config);
        }

        function renderDashboardCharts() {
            if (typeof Chart === 'undefined') return;
            const statusCounts = getCountByStatus();
            const priorityCounts = getCountByPriority();
            const vehicleUsageCounts = getVehicleUsageCounts();
            const nextSignature = JSON.stringify({ statusCounts, priorityCounts, vehicleUsageCounts });
            if (nextSignature === lguDashboardChartSignature) return;
            lguDashboardChartSignature = nextSignature;

            lguStatusChart = upsertChart(lguStatusChart, 'statusChart', {
                type: 'doughnut',
                data: {
                    labels: Object.keys(statusCounts),
                    datasets: [{ data: Object.values(statusCounts) }]
                },
                options: { responsive: true, plugins: { legend: { position: 'bottom' } } }
            });

            lguPriorityChart = upsertChart(lguPriorityChart, 'priorityChart', {
                type: 'bar',
                data: {
                    labels: Object.keys(priorityCounts),
                    datasets: [{ label: 'Requests', data: Object.values(priorityCounts) }]
                },
                options: {
                    responsive: true,
                    plugins: { legend: { display: false } },
                    scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }
                }
            });

            lguVehicleUsageChart = upsertChart(lguVehicleUsageChart, 'vehicleUsageChart', {
                type: 'bar',
                data: {
                    labels: Object.keys(vehicleUsageCounts),
                    datasets: [{ label: 'Trips', data: Object.values(vehicleUsageCounts) }]
                },
                options: {
                    responsive: true,
                    plugins: { legend: { display: false } },
                    scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }
                }
            });
        }

        function renderAll() {
            // Keep global badges/counts current, but only rebuild the visible workspace.
            // This avoids expensive hidden report/audit/archive renders during every sync tick.
            renderStats();
            renderDashboardCharts();
            renderNotifications();
            renderActiveTab();
            applyRoleVisibility();
        }

        async function refreshSharedStateSilently(manual = false) {
            if (refreshSharedStateInProgress) {
                if (manual) setSyncStatus('A sync check is already running.', 'working');
                return false;
            }
            if (!manual && document.hidden) return false;

            refreshSharedStateInProgress = true;
            try {
                const recordRefresh = await refreshRecordLevelState(manual);
                if (recordRefresh) return true;

                // Once record-level sheets exist, never fall back to the old full System State
                // snapshot. That snapshot is backup-only and can be minutes behind; loading it
                // is what made approved/scheduled requests reappear in the Approval Queue and
                // made report rows blink/disappear during refresh.
                if (recordLevelBackendAvailable) return false;

                // Do not pull legacy snapshot data while local record changes are still queued.
                if (hasPendingRecordSync()) return false;

                // Fallback only for older deployments that do not yet have record-level sheets.
                if (syncInProgress) return false;
                const remote = await gsPromise('getState');
                const normalized = normalizeStatePayload(remote);
                const incomingHash = getStatePayloadHash(normalized);
                if (!incomingHash || incomingHash === lastRemoteStateHash) {
                    if (manual) {
                        setSyncStatus(lastSyncStamp ? `Already up to date. Last successful sync was at ${lastSyncStamp}.` : 'Already up to date.', 'success');
                    }
                    return false;
                }
                const currentRole = state.currentRole;
                applyRemoteStatePayload(normalized);
                state.currentRole = currentRole === 'admin' ? 'admin' : 'secondary';
                repairScheduledRequestStatuses(true);
                lastRemoteStateHash = getStatePayloadHash(snapshotStatePayload());
                renderAll();
                setSyncStatus(manual ? 'Team data refreshed successfully.' : 'New shared updates loaded.', 'success');
                return true;
            } catch (err) {
                if (manual) {
                    setSyncStatus('Refresh failed. Showing the latest local data.', 'danger');
                }
                return false;
            } finally {
                refreshSharedStateInProgress = false;
            }
        }

        async function manualRefreshSharedState() {
            // Manual team refresh is intentionally not written to the audit log.
            // The audit log should stay focused on requests, approvals, schedules, dispatch, exports, deletes, and backups.
            setSyncStatus('Checking latest shared team data…', 'working');
            clearTimeout(syncDebounceTimer);
            if (pendingSyncJob) {
                await flushRemoteSync();
            }
            await flushRecordSyncQueue();
            await refreshSharedStateSilently(true);
        }

        function switchTab(tabId, options = {}) {
            document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tabId));
            document.querySelectorAll('.tab-pane').forEach(tab => tab.classList.toggle('active', tab.id === tabId));
            if (!options.skipRender) renderAll();
        }

        function isAdminAuthenticated() {
            return sessionStorage.getItem(ADMIN_SESSION_KEY) === 'true';
        }

        function getStoredAdminPin() {
            return localStorage.getItem(ADMIN_PIN_KEY) || '';
        }

        // --- 10/10 UPGRADE: Refactored to handle Async Hashing ---
        async function configureAdminPin() {
            const firstPin = prompt('Create a local Admin PIN for this browser (minimum 4 characters):');
            if (firstPin === null) return false;
            const normalizedFirst = cleanInput(firstPin);
            if (normalizedFirst.length < 4) {
                showAlert('requestAlert', 'Admin PIN must be at least 4 characters.', 'danger');
                return false;
            }
            const confirmPin = prompt('Re-enter the Admin PIN to confirm:');
            if (confirmPin === null) return false;
            if (normalizedFirst !== cleanInput(confirmPin)) {
                showAlert('requestAlert', 'Admin PIN confirmation did not match.', 'danger');
                return false;
            }

            const pinHash = await hashPIN(normalizedFirst);
            localStorage.setItem(ADMIN_PIN_KEY, pinHash);
            sessionStorage.setItem(ADMIN_SESSION_KEY, 'true');
            showAlert('requestAlert', 'Admin PIN created securely for this browser.', 'success');
            return true;
        }

        async function promptAdminPassword() {
            const savedPinHash = getStoredAdminPin();
            if (!savedPinHash) {
                return await configureAdminPin();
            }
            const entered = prompt('Enter the Admin PIN for this browser:');
            if (entered === null) return false;

            const enteredHash = await hashPIN(cleanInput(entered));
            if (enteredHash === savedPinHash) {
                sessionStorage.setItem(ADMIN_SESSION_KEY, 'true');
                return true;
            }
            showAlert('requestAlert', 'Incorrect Admin PIN.', 'danger');
            return false;
        }

        async function switchRole(role) {
            if (AUTH_ROLE_MODE) {
                if (!state.currentUser) {
                    document.body.classList.add('auth-required');
                    return;
                }
                if (role === 'admin' && !isCurrentFirebaseAdmin()) {
                    showAlert('requestAlert', 'Admin role required. Sign in with an admin account.', 'danger');
                    document.querySelectorAll('.role-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.role === state.currentRole));
                    return;
                }
            } else if (role === 'admin' && !isAdminAuthenticated()) {
                const authenticated = await promptAdminPassword();
                if (!authenticated) {
                    document.querySelectorAll('.role-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.role === state.currentRole));
                    return;
                }
            }
            state.currentRole = role;
            markNotificationsRead(role);
            applyRoleVisibility();
            updateAuthUserDisplay();
            renderNotifications();
            switchTab(role === 'admin' ? 'approvals' : 'schedule');
        }

        function xmlEscape(value) {
            return String(value == null ? '' : value)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&apos;');
        }

        function columnLetter(index) {
            let n = index + 1;
            let s = '';
            while (n > 0) {
                const rem = (n - 1) % 26;
                s = String.fromCharCode(65 + rem) + s;
                n = Math.floor((n - 1) / 26);
            }
            return s;
        }

        function buildSheetXml(rows) {
            const safeRows = Array.isArray(rows) && rows.length ? rows : [['']];
            const sheetRows = safeRows.map((row, rowIndex) => {
                const cells = row.map((value, colIndex) => {
                    const ref = `${columnLetter(colIndex)}${rowIndex + 1}`;
                    if (typeof value === 'number' && Number.isFinite(value)) {
                        return `<c r="${ref}"><v>${value}</v></c>`;
                    }
                    if (typeof value === 'boolean') {
                        return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
                    }
                    const textValue = value == null ? '' : String(value);
                    if (textValue.startsWith('=')) {
                        return `<c r="${ref}"><f>${xmlEscape(textValue.slice(1))}</f></c>`;
                    }
                    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(textValue)}</t></is></c>`;
                }).join('');
                return `<row r="${rowIndex + 1}">${cells}</row>`;
            }).join('');

            const lastCell = `${columnLetter(Math.max(0, (safeRows[0]?.length || 1) - 1))}${Math.max(1, safeRows.length)}`;
            return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><dimension ref="A1:${lastCell}"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/><sheetData>${sheetRows}</sheetData></worksheet>`;
        }

        function makeCrcTable() {
            const table = new Uint32Array(256);
            for (let i = 0; i < 256; i += 1) {
                let c = i;
                for (let j = 0; j < 8; j += 1) {
                    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
                }
                table[i] = c >>> 0;
            }
            return table;
        }

        const CRC_TABLE = makeCrcTable();

        function crc32(bytes) {
            let crc = 0xFFFFFFFF;
            for (let i = 0; i < bytes.length; i += 1) {
                crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
            }
            return (crc ^ 0xFFFFFFFF) >>> 0;
        }

        function dosDateTime(date = new Date()) {
            const year = Math.max(1980, date.getFullYear());
            const month = date.getMonth() + 1;
            const day = date.getDate();
            const hours = date.getHours();
            const minutes = date.getMinutes();
            const seconds = Math.floor(date.getSeconds() / 2);
            return {
                time: ((hours & 0x1F) << 11) | ((minutes & 0x3F) << 5) | (seconds & 0x1F),
                date: (((year - 1980) & 0x7F) << 9) | ((month & 0x0F) << 5) | (day & 0x1F)
            };
        }

        function createZip(files) {
            const encoder = new TextEncoder();
            const fileEntries = files.map(file => {
                const nameBytes = encoder.encode(file.name);
                const dataBytes = encoder.encode(file.content);
                const crc = crc32(dataBytes);
                return { nameBytes, dataBytes, crc, name: file.name };
            });

            let offset = 0;
            const localParts = [];
            const centralParts = [];
            const stamp = dosDateTime(new Date());

            fileEntries.forEach(entry => {
                const localHeader = new Uint8Array(30 + entry.nameBytes.length);
                const localView = new DataView(localHeader.buffer);
                localView.setUint32(0, 0x04034b50, true);
                localView.setUint16(4, 20, true);
                localView.setUint16(6, 0, true);
                localView.setUint16(8, 0, true);
                localView.setUint16(10, stamp.time, true);
                localView.setUint16(12, stamp.date, true);
                localView.setUint32(14, entry.crc, true);
                localView.setUint32(18, entry.dataBytes.length, true);
                localView.setUint32(22, entry.dataBytes.length, true);
                localView.setUint16(26, entry.nameBytes.length, true);
                localView.setUint16(28, 0, true);
                localHeader.set(entry.nameBytes, 30);
                localParts.push(localHeader, entry.dataBytes);

                const centralHeader = new Uint8Array(46 + entry.nameBytes.length);
                const centralView = new DataView(centralHeader.buffer);
                centralView.setUint32(0, 0x02014b50, true);
                centralView.setUint16(4, 20, true);
                centralView.setUint16(6, 20, true);
                centralView.setUint16(8, 0, true);
                centralView.setUint16(10, 0, true);
                centralView.setUint16(12, stamp.time, true);
                centralView.setUint16(14, stamp.date, true);
                centralView.setUint32(16, entry.crc, true);
                centralView.setUint32(20, entry.dataBytes.length, true);
                centralView.setUint32(24, entry.dataBytes.length, true);
                centralView.setUint16(28, entry.nameBytes.length, true);
                centralView.setUint16(30, 0, true);
                centralView.setUint16(32, 0, true);
                centralView.setUint16(34, 0, true);
                centralView.setUint16(36, 0, true);
                centralView.setUint32(38, 0, true);
                centralView.setUint32(42, offset, true);
                centralHeader.set(entry.nameBytes, 46);
                centralParts.push(centralHeader);

                offset += localHeader.length + entry.dataBytes.length;
            });

            const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
            const endRecord = new Uint8Array(22);
            const endView = new DataView(endRecord.buffer);
            endView.setUint32(0, 0x06054b50, true);
            endView.setUint16(4, 0, true);
            endView.setUint16(6, 0, true);
            endView.setUint16(8, fileEntries.length, true);
            endView.setUint16(10, fileEntries.length, true);
            endView.setUint32(12, centralSize, true);
            endView.setUint32(16, offset, true);
            endView.setUint16(20, 0, true);

            return new Blob([...localParts, ...centralParts, endRecord], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        }

        function sanitizeWorksheetName(name, index) {
            const fallback = `Sheet ${index + 1}`;
            const cleaned = String(name || fallback).replace(/[\/:*?\[\]]/g, ' ').trim();
            return (cleaned || fallback).slice(0, 31);
        }

        function buildWorkbookFiles(sheetSpecs, titleText) {
            const safeSheets = Array.isArray(sheetSpecs) && sheetSpecs.length ? sheetSpecs : [{ sheetName: 'Sheet 1', values: [['']] }];
            const timestamp = new Date().toISOString();
            const sheetOverrides = safeSheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
            const workbookSheets = safeSheets.map((sheet, index) => `<sheet name="${xmlEscape(sanitizeWorksheetName(sheet.sheetName, index))}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('');
            const workbookRels = safeSheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('');
            const worksheetFiles = safeSheets.map((sheet, index) => ({
                name: `xl/worksheets/sheet${index + 1}.xml`,
                content: buildSheetXml(sheet.values)
            }));

            return [
                {
                    name: '[Content_Types].xml',
                    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheetOverrides}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`
                },
                {
                    name: '_rels/.rels',
                    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`
                },
                {
                    name: 'docProps/core.xml',
                    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>ChatGPT</dc:creator><cp:lastModifiedBy>ChatGPT</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${timestamp}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${timestamp}</dcterms:modified><dc:title>${xmlEscape(titleText || 'Vehicle Summary Report')}</dc:title></cp:coreProperties>`
                },
                {
                    name: 'docProps/app.xml',
                    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Vehicle Scheduling System</Application></Properties>`
                },
                {
                    name: 'xl/workbook.xml',
                    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheets}</sheets><calcPr calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>`
                },
                {
                    name: 'xl/_rels/workbook.xml.rels',
                    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${workbookRels}</Relationships>`
                },
                ...worksheetFiles
            ];
        }

        function exportSummaryToExcel() {
            const batchId = generateExportBatchId();
            const reportData = getReportExportData(batchId);
            const workbookTitle = 'Detailed Summary Report with Graph Dashboard';
            if (!reportData.detailRows.length) {
                alert('No filtered report data available to export to Excel.');
                return;
            }

            setButtonLoading('exportExcelBtn', true);
            setTimeout(() => {
                const files = buildWorkbookFiles(reportData.sheets, workbookTitle);
                const blob = createZip(files);
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `vehicle_reports_${batchId}.xlsx`;
                document.body.appendChild(link);
                link.click();
                document.body.removeChild(link);
                URL.revokeObjectURL(url);
                logAudit('Excel Workbook Exported', 'Reports', batchId, 'Reports exported to Excel workbook with chart dashboard and chart data tabs.', { batchId, sheetCount: reportData.sheets.length, rowCount: reportData.detailRows.length });
                persistState(null, '', 'success');
                setButtonLoading('exportExcelBtn', false, 'Export Excel Workbook');
            }, 100);
        }

        function getSummaryExportRows() {
            return getReportExportData().sheets[0].rows;
        }

        function showReportsMessage(message, type = 'info') {
            const alertId = document.getElementById('reportsAlert') ? 'reportsAlert' : 'scheduleAlert';
            showAlert(alertId, message, type);
        }

        function maskLongValue(value, visibleStart = 26, visibleEnd = 14) {
            const text = String(value || '').trim();
            if (!text) return 'Not set';
            if (text.length <= visibleStart + visibleEnd + 8) return text;
            return text.slice(0, visibleStart) + ' ... ' + text.slice(-visibleEnd);
        }

        function updateBackendSettingsPanel() {
            rememberLatestSharedBackendSettings();
            const backendUrl = getSharedAppUrl();
            const spreadsheetId = getTargetSpreadsheetId();
            const releaseText = APP_RELEASE_VERSION + ' - manual backend settings enabled';
            const syncText = (lastSyncStamp ? 'Last successful sync: ' + lastSyncStamp : 'No successful team sync yet') + ' - auto refresh every ' + Math.round(RECORD_LEVEL_REFRESH_INTERVAL_MS / 1000) + ' seconds';

            const backendEl = document.getElementById('currentBackendUrlText');
            const spreadsheetEl = document.getElementById('currentSpreadsheetIdText');
            const releaseEl = document.getElementById('currentAppReleaseText');
            const syncEl = document.getElementById('currentSyncStatusText');

            if (backendEl) backendEl.textContent = maskLongValue(backendUrl, 42, 18);
            if (spreadsheetEl) spreadsheetEl.textContent = spreadsheetId || 'Not set';
            if (releaseEl) releaseEl.textContent = releaseText;
            if (syncEl) syncEl.textContent = syncText;
        }

        function openTargetSpreadsheet() {
            rememberLatestSharedBackendSettings();
            const spreadsheetUrl = getSpreadsheetUrlFromId(getTargetSpreadsheetId());
            if (!spreadsheetUrl) {
                showReportsMessage('No target Spreadsheet ID is configured yet.', 'danger');
                updateBackendSettingsPanel();
                return;
            }
            window.open(spreadsheetUrl, '_blank', 'noopener');
            showReportsMessage('Target Google Sheets workbook opened in a new tab.', 'success');
            updateBackendSettingsPanel();
        }

        async function copySharedBackendUrl() {
            rememberLatestSharedBackendSettings();
            const backendUrl = getSharedAppUrl();
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(backendUrl);
                    showReportsMessage('Current Apps Script URL copied.', 'success');
                    updateBackendSettingsPanel();
                    return;
                }
            } catch (err) {
                // Clipboard can be blocked by browser permissions. Fall back to a page message.
            }
            showReportsMessage('Current Apps Script URL: ' + maskLongValue(backendUrl, 60, 18), 'info');
            updateBackendSettingsPanel();
        }

        function setGoogleSheetsExportUrl() {
            const current = getSharedAppUrl();
            const incoming = prompt('Paste the deployed Apps Script Web App URL. It must start with https://script.google.com/macros/s/ and end with /exec. Leave blank to restore the default URL.', current || '');
            if (incoming === null) return;

            const url = String(incoming || '').trim();
            if (!url) {
                localStorage.removeItem(GOOGLE_EXPORT_URL_KEY);
                rememberLatestSharedBackendSettings();
                showReportsMessage('Apps Script URL reset to the default saved in this file.', 'success');
                updateBackendSettingsPanel();
                return;
            }

            if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/i.test(url)) {
                showReportsMessage('Invalid Apps Script Web App URL. It must be a deployed /exec URL.', 'danger');
                updateBackendSettingsPanel();
                return;
            }

            localStorage.setItem(GOOGLE_EXPORT_URL_KEY, url);
            showReportsMessage('Apps Script URL saved manually for this browser/device.', 'success');
            updateBackendSettingsPanel();
        }

        function setGoogleSheetsSpreadsheetId() {
            const current = getTargetSpreadsheetId();
            const incoming = prompt('Paste the target Spreadsheet ID or full Google Sheets URL. Leave blank to restore the default Spreadsheet ID.', current || '');
            if (incoming === null) return;

            const raw = String(incoming || '').trim();
            if (!raw) {
                localStorage.removeItem(GOOGLE_EXPORT_SPREADSHEET_ID_KEY);
                rememberLatestSharedBackendSettings();
                showReportsMessage('Spreadsheet ID reset to the default saved in this file.', 'success');
                updateBackendSettingsPanel();
                return;
            }

            const spreadsheetId = extractSpreadsheetId(raw);
            if (!spreadsheetId) {
                showReportsMessage('Invalid Spreadsheet ID or Google Sheets URL.', 'danger');
                updateBackendSettingsPanel();
                return;
            }

            localStorage.setItem(GOOGLE_EXPORT_SPREADSHEET_ID_KEY, spreadsheetId);
            showReportsMessage('Spreadsheet ID saved manually for this browser/device.', 'success');
            updateBackendSettingsPanel();
        }

        async function freshStartGoogleSheetsReports() {
            const targetSpreadsheetId = getTargetSpreadsheetId();
            if (!targetSpreadsheetId) {
                showReportsMessage('Please set a Spreadsheet ID before using Fresh Start Reports.', 'danger');
                return;
            }

            const confirmed = confirm('Fresh Start Reports will clear the Google Sheets report tabs (Detailed Summary, Daily Summary, Weekly Summary, Monthly Summary), clear deleted export copies, and reset the saved export history on this browser. It will NOT delete requests, schedules, dispatch records, vehicles, drivers, or the audit log. Continue?');
            if (!confirmed) return;

            setButtonLoading('btnFreshStartReports', true, 'Clearing...');

            try {
                const emptySheets = getEmptyReportExportSheets().map(sheet => ({
                    sheetName: sheet.sheetName,
                    writeMode: 'replace',
                    values: sheet.values,
                    valueInputOption: 'USER_ENTERED'
                }));

                const result = await gsPromise('exportSummary', {
                    spreadsheetId: targetSpreadsheetId,
                    spreadsheetName: 'Vehicle Reports ' + new Date().toISOString().slice(0, 10),
                    folderUrl: GOOGLE_DRIVE_FOLDER_URL,
                    generatedAt: new Date().toISOString(),
                    batchId: 'FRESH-START-' + getManilaDateKey(),
                    exportMode: 'fresh-start-report-tabs',
                    writeMode: 'replace',
                    appendHistory: false,
                    preservePreviousBatches: false,
                    createAutoTabs: false,
                    chartSpecs: getGoogleSheetsChartSpecs(),
                    sheets: emptySheets
                });

                const deletedExportRowsToClear = Array.isArray(state.deletedExportRows) ? [...state.deletedExportRows] : [];
                deletedExportRowsToClear.forEach(row => {
                    const id = row && row.id ? row.id : '';
                    if (id) queueRecordDelete(RECORD_TABLES.deletedExportRows, id);
                });
                state.deletedExportRows = [];
                saveGoogleExportArchive([]);
                localStorage.removeItem(GOOGLE_EXPORT_BATCH_STATE_KEY);
                localStorage.removeItem(GOOGLE_EXPORT_LAST_BATCH_ID_KEY);
                logAudit('Google Sheets Reports Fresh Start', 'Reports', targetSpreadsheetId, 'Google Sheets report tabs, deleted export copies, and local export history were reset. Operational records and audit logs were not deleted.', { spreadsheetId: targetSpreadsheetId, reportTabsCleared: true, deletedExportCopiesCleared: deletedExportRowsToClear.length });
                persistState(null, '', 'success');
                showReportsMessage('Fresh Start complete. The report tabs and deleted export copies were cleared. The next Google Sheets export will begin a clean live report.', 'success');
                updateBackendSettingsPanel();
                const destination = result.spreadsheetUrl || result.sheetUrl || getSpreadsheetUrlFromId(targetSpreadsheetId);
                if (destination) window.open(destination, '_blank');
            } catch (error) {
                const message = String(error && error.message ? error.message : 'Unknown error.');
                showReportsMessage('Fresh Start failed. ' + message, 'danger');
            } finally {
                setButtonLoading('btnFreshStartReports', false, 'Fresh Start Reports');
            }
        }

        async function exportSummaryToGoogleSheets() {
            const batchId = generateExportBatchId();
            const reportData = getReportExportData(batchId);
            if (!reportData.detailRows.length) {
                showReportsMessage('No filtered report data available to export to Google Sheets.', 'info');
                return;
            }

            setButtonLoading('btnGoogleSheetExport', true, 'Exporting...');

            try {
                const historicalExportData = buildHistoricalGoogleSheetsExportData(reportData);
                const optimizedSheets = historicalExportData.sheets.map(sheet => ({
                    sheetName: sheet.sheetName,
                    writeMode: ['Detailed Summary', 'Daily Summary', 'Weekly Summary', 'Monthly Summary', 'Chart Dashboard', 'Daily Chart Data', 'Weekly Chart Data', 'Monthly Chart Data', 'Odometer Chart Data', 'Apps Script Chart Setup'].includes(sheet.sheetName) ? 'replace' : (sheet.writeMode || 'replace'),
                    values: buildGoogleSheetsExportValues(sheet),
                    timeFormat: 'h:mm AM/PM',
                    timeColumns: ['Time', 'Time Needed'],
                    forceTimeAsAmPmText: true,
                    valueInputOption: 'USER_ENTERED'
                }));
                const rowCount = countGoogleSheetPayloadRows(optimizedSheets);

                const targetSpreadsheetId = getTargetSpreadsheetId();
                const payload = {
                    spreadsheetId: targetSpreadsheetId,
                    spreadsheetName: `Vehicle Reports ${new Date().toISOString().slice(0, 10)}`,
                    folderUrl: GOOGLE_DRIVE_FOLDER_URL,
                    generatedAt: new Date().toISOString(),
                    batchId,
                    filters: {
                        from: document.getElementById('reportDateFrom')?.value || '',
                        to: document.getElementById('reportDateTo')?.value || '',
                        status: document.getElementById('reportStatusFilter')?.value || 'all',
                        trackingNumber: document.getElementById('reportTrackingFilter')?.value || '',
                        district: document.getElementById('reportDistrictFilter')?.value || '',
                        barangay: document.getElementById('reportBarangayFilter')?.value || ''
                    },
                    sheetCount: optimizedSheets.length,
                    exportMode: 'live-report-mirror-replace',
                    appendHistory: false,
                    preservePreviousBatches: false,
                    optimizeForSpeed: true,
                    writeStrategy: 'bulk-setValues',
                    chunkSize: GOOGLE_SHEETS_EXPORT_CHUNK_SIZE,
                    expectedRowCount: rowCount,
                    timeFormat: 'h:mm AM/PM',
                    timeColumns: ['Time', 'Time Needed'],
                    forceTimeAsAmPmText: true,
                    valueInputOption: 'USER_ENTERED',
                    chartSpecs: getGoogleSheetsChartSpecs(),
                    nativeCharts: true,
                    chartDashboardSheetName: 'Chart Dashboard',
                    chartSetupSheetName: 'Apps Script Chart Setup',
                    rebuildNativeCharts: true,
                    sheets: optimizedSheets
                };

                if (rowCount > 500) setButtonLoading('btnGoogleSheetExport', true, `Exporting ${rowCount} rows...`);
                const result = await gsPromise('exportSummary', payload);
                saveGoogleExportArchive(reportData.sheets[0].rows || []);
                logAudit('Google Sheets Exported', 'Reports', batchId, 'Reports exported to Google Sheets workbook with chart dashboard and chart data tabs.', { batchId, sheetCount: optimizedSheets.length, rowCount, spreadsheetId: targetSpreadsheetId || 'new workbook' });
                persistState(null, '', 'success');
                const destination = result.spreadsheetUrl || result.sheetUrl || getSpreadsheetUrlFromId(targetSpreadsheetId) || result.folderUrl || GOOGLE_DRIVE_FOLDER_URL;
                window.open(destination, '_blank');
                showReportsMessage(`Report exported to Google Sheets successfully with daily, weekly, monthly, and odometer graph dashboard tabs${targetSpreadsheetId ? ' and synced to the target Spreadsheet ID.' : '.'} Report tabs were replaced with the current live report. Deleted/archived rows are kept out unless you filter Status = Deleted. Rows prepared: ${rowCount}.${result.rowCount != null ? ' Rows written: ' + result.rowCount : ''}`, 'success');
                updateBackendSettingsPanel();
            } catch (error) {
                const message = String(error && error.message ? error.message : 'Unknown error.');
                showReportsMessage(`Google Sheets export failed. ${message}`, 'danger');
            } finally {
                setButtonLoading('btnGoogleSheetExport', false, 'Google Sheets Workbook');
            }
        }

        function resetAllData() {
            if (!confirm('Clear all saved requests, approvals, schedules, trip updates, notifications, vehicles, and drivers? The audit log will keep a reset record and export copies of deleted trips.')) return;
            state.schedules.forEach(schedule => archiveDeletedReportRow(schedule, getRequestById(schedule.requestId), 'System reset retained copy'));
            state.requests
                .filter(request => !state.schedules.some(schedule => schedule.requestId === request.id))
                .forEach(request => archiveDeletedRequestForExports(request, 'System reset retained request copy'));
            logAudit('System Data Reset', 'System', 'reset', 'All operational data was cleared from this device. Retained export copies were created for deleted records.', { previousRequests: state.requests.length, previousSchedules: state.schedules.length, previousDispatchLogs: state.dispatchLogs.length, exportCopyRetained: true });
            state.requests.forEach(request => queueRecordDelete(RECORD_TABLES.requests, request.id));
            state.schedules.forEach(schedule => queueRecordDelete(RECORD_TABLES.schedules, schedule.id));
            state.dispatchLogs.forEach(log => queueRecordDelete(RECORD_TABLES.dispatchLogs, log.id));
            state.vehicles.forEach(vehicle => queueRecordDelete(RECORD_TABLES.vehicles, vehicle.id));
            state.drivers.forEach(driver => queueRecordDelete(RECORD_TABLES.drivers, cleanInput(driver)));
            state.notifications.forEach(note => queueRecordDelete(RECORD_TABLES.notifications, note.id));
            state.requests = [];
            state.schedules = [];
            state.dispatchLogs = [];
            state.vehicles = [];
            state.drivers = [];
            state.notifications = [];
            seedDefaults();
            populateReportBarangays();
            renderAll();
            persistState('approvalAlert', 'All data has been cleared from this device.', 'success');
        }

        async function bootstrap() {
            rememberLatestSharedBackendSettings();
            const cachedState = localStorage.getItem(STORAGE_KEY);
            if (cachedState) {
                try {
                    applyRemoteStatePayload(JSON.parse(cachedState));
                    repairScheduledRequestStatuses(false);
                } catch (err) {
                    // Ignore corrupt local cache and continue with safe defaults.
                }
            }
            seedDefaults();
            repairScheduledRequestStatuses(false);
            lastRemoteStateHash = getStatePayloadHash(snapshotStatePayload());
            resetPassengerNameBuilder();
            initializeRouteSelectors();
            ensureTrackingNumber();
            ensureRequestDateTime();
            renderAll();

            try {
                const loadedRecordLevel = await loadRecordLevelState();

                if (!loadedRecordLevel) {
                    const remote = await gsPromise('getState');
                    const normalized = normalizeStatePayload(remote);
                    const localRaw = localStorage.getItem(STORAGE_KEY);
                    const hasRemoteData = normalized.requests.length || normalized.schedules.length || normalized.dispatchLogs.length || normalized.notifications.length || normalized.vehicles.length || normalized.drivers.length || normalized.auditLogs.length || normalized.deletedExportRows.length || normalized.deletedAuditLogs.length;

                    if (hasRemoteData) {
                        applyRemoteStatePayload(normalized);
                        await syncAllRecordsToBackend('state-migration');
                    } else if (localRaw) {
                        try {
                            applyRemoteStatePayload(JSON.parse(localRaw));
                            seedDefaults();
                            await syncAllRecordsToBackend('local-migration');
                        } catch (err) {
                            applyRemoteStatePayload(normalized);
                        }
                    } else {
                        applyRemoteStatePayload(normalized);
                        seedDefaults();
                        await syncAllRecordsToBackend('first-run-seed');
                    }
                }

                state.currentRole = 'secondary';
                lastRemoteStateHash = getStatePayloadHash(snapshotStatePayload());
                ensureAutomaticBackups();
                renderAll();
                initializeRouteSelectors();
                ensureTrackingNumber();
                ensureRequestDateTime();
                window.addEventListener('focus', refreshSharedStateSilently);
                setSyncStatus('Auto team sync ready. Manual Apps Script URL and Spreadsheet ID settings are active.', 'success');
                setInterval(refreshSharedStateSilently, RECORD_LEVEL_REFRESH_INTERVAL_MS);
            } catch (err) {
                const localRaw = localStorage.getItem(STORAGE_KEY);
                if (localRaw) {
                    try {
                        applyRemoteStatePayload(JSON.parse(localRaw));
                        seedDefaults();
                        repairScheduledRequestStatuses(false);
                        lastRemoteStateHash = getStatePayloadHash(snapshotStatePayload());
                        ensureAutomaticBackups();
                        renderAll();
                        initializeRouteSelectors();
                        showAlert('requestAlert', 'Loaded your last local backup because shared sync is unavailable.', 'info');
                        setSyncStatus('Using local backup until record-level sync becomes available.', 'danger');
                        return;
                    } catch (cacheErr) { }
                }
                showAlert('requestAlert', 'Could not load shared data. Check the Apps Script web app deployment.', 'danger');
                setSyncStatus('Record-level sync is unavailable. Working locally for now.', 'danger');
            }
        }

        // ====================== FIREBASE REAL-TIME BACKEND ======================
        // Replaces Apps Script polling for live team sync. Google Sheets report/export
        // tools remain available elsewhere in the app.
        // Production deployment note:
        // Replace this Firebase configuration with the official LGU Firebase project before real deployment.
        // The current values are suitable only for controlled capstone validation.
        const firebaseConfig = {
            apiKey: "AIzaSyCCwmwy7AQ6ADy39vlEVLif63oCnbg0CR8",
            authDomain: "lgu-fleet-auth-test.firebaseapp.com",
            databaseURL: "https://lgu-fleet-auth-test-default-rtdb.firebaseio.com",
            projectId: "lgu-fleet-auth-test",
            storageBucket: "lgu-fleet-auth-test.firebasestorage.app",
            messagingSenderId: "102919105203",
            appId: "1:102919105203:web:1017f7304414667c66dec6"
        };

        const FIREBASE_PATHS = {
            'Requests': 'requests',
            'Schedules': 'schedules',
            'Dispatch Logs': 'dispatchLogs',
            'Vehicles': 'vehicles',
            'Drivers': 'drivers',
            'Notifications': 'notifications',
            'Audit Log': 'auditLogs',
            'Deleted Export Rows': 'deletedExportRows',
            'Deleted Audit Logs': 'deletedAuditLogs'
        };

        const AUTH_ROLE_MODE = true;
        const AUTH_DATA_ROOT = 'fleetAuthApp';
        const AUTH_USER_ROOT = 'fleetAuthUsers';
        let authBootstrapStarted = false;
        let manualAuthActionStarted = false;
        let authReadyUser = null;

        const FIREBASE_PATH_TO_STATE_KEY = {
            requests: 'requests',
            schedules: 'schedules',
            dispatchLogs: 'dispatchLogs',
            vehicles: 'vehicles',
            drivers: 'drivers',
            notifications: 'notifications',
            auditLogs: 'auditLogs',
            deletedExportRows: 'deletedExportRows',
            deletedAuditLogs: 'deletedAuditLogs'
        };

        // Set to true only if you still want every record mutation mirrored to the Apps Script backend.
        // Firebase is the primary live-sync backend in this build.
        const FIREBASE_KEEP_APPS_SCRIPT_BACKUP = false;

        let firebaseAppInstance = null;
        let firebaseDbInstance = null;
        let firebaseAuthInstance = null;
        let firebaseRealtimeStarted = false;
        let firebaseApplyingRemote = false;
        const firebaseWriteTimers = {};


        // Firebase Realtime Database does not allow object keys containing . # $ / [ ] .
        // Some report/audit export rows use headers like "Date / Time" and "Tracking No.".
        // Encode keys only while storing in Firebase, then decode them when reading back.
        function encodeFirebaseKey(key) {
            return String(key == null ? '' : key)
                .replace(/%/g, '%25')
                .replace(/\./g, '%2E')
                .replace(/#/g, '%23')
                .replace(/\$/g, '%24')
                .replace(/\//g, '%2F')
                .replace(/\[/g, '%5B')
                .replace(/\]/g, '%5D') || '_blank';
        }

        function decodeFirebaseKey(key) {
            return String(key == null ? '' : key)
                .replace(/%5D/gi, ']')
                .replace(/%5B/gi, '[')
                .replace(/%2F/gi, '/')
                .replace(/%24/gi, '$')
                .replace(/%23/gi, '#')
                .replace(/%2E/gi, '.')
                .replace(/%25/gi, '%');
        }

        function encodeFirebaseValue(value) {
            if (value === undefined) return null;
            if (Array.isArray(value)) return value.map(item => encodeFirebaseValue(item));
            if (value && typeof value === 'object') {
                const encoded = {};
                Object.entries(value).forEach(([key, entryValue]) => {
                    if (entryValue === undefined) return;
                    encoded[encodeFirebaseKey(key)] = encodeFirebaseValue(entryValue);
                });
                return encoded;
            }
            if (typeof value === 'string') return sanitizeStoredString(value);
            if (typeof value === 'number' && !Number.isFinite(value)) return null;
            return value;
        }

        function decodeFirebaseValue(value) {
            if (Array.isArray(value)) return value.map(item => decodeFirebaseValue(item));
            if (value && typeof value === 'object') {
                const decoded = {};
                Object.entries(value).forEach(([key, entryValue]) => {
                    decoded[decodeFirebaseKey(key)] = decodeFirebaseValue(entryValue);
                });
                return decoded;
            }
            return value;
        }

        function isFirebaseConfigReady() {
            return !!(firebaseConfig.apiKey && firebaseConfig.databaseURL && !/X{6,}/.test(firebaseConfig.apiKey));
        }

        function getFirebasePathFromTable(table) {
            if (FIREBASE_PATHS[table]) return FIREBASE_PATHS[table];
            if (FIREBASE_PATH_TO_STATE_KEY[table]) return table;
            return '';
        }

        function sortFirebaseKeys(a, b) {
            const an = Number(a);
            const bn = Number(b);
            if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
            return String(a).localeCompare(String(b));
        }

        function normalizeFirebaseCollection(value, stateKey) {
            let rows = [];
            if (Array.isArray(value)) {
                rows = value.filter(item => item !== null && item !== undefined);
            } else if (value && typeof value === 'object') {
                rows = Object.keys(value).sort(sortFirebaseKeys).map(key => value[key]).filter(item => item !== null && item !== undefined);
            }

            rows = rows.map(item => decodeFirebaseValue(item));

            if (stateKey === 'drivers') {
                return rows
                    .map(driver => typeof driver === 'object' ? cleanInput(driver.name || driver.id || '') : cleanInput(driver))
                    .filter(Boolean);
            }

            return rows.filter(row => row && typeof row === 'object');
        }

        function hasFirebaseCollectionData(value) {
            if (Array.isArray(value)) return value.some(item => item !== null && item !== undefined);
            if (value && typeof value === 'object') return Object.keys(value).length > 0;
            return false;
        }

        function hasAnyFirebaseData(rootValue) {
            const root = rootValue || {};
            return Object.keys(FIREBASE_PATH_TO_STATE_KEY).some(path => hasFirebaseCollectionData(root[path]));
        }

        function hasAnyLocalOperationalData() {
            return Object.values(FIREBASE_PATH_TO_STATE_KEY).some(key => Array.isArray(state[key]) && state[key].length > 0);
        }

        function initializeFirebaseBackend() {
            if (!isFirebaseConfigReady()) {
                setSyncStatus('Firebase configuration is incomplete. Add the official production Firebase credentials before deployment.', 'danger');
                return false;
            }
            if (!window.firebase || !firebase.database || !firebase.auth) {
                setSyncStatus('Firebase SDK could not be loaded. Check your internet connection or CDN access.', 'danger');
                return false;
            }
            try {
                firebaseAppInstance = firebase.apps && firebase.apps.length ? firebase.app() : firebase.initializeApp(firebaseConfig);
                firebaseDbInstance = firebase.database(firebaseAppInstance);
                firebaseAuthInstance = firebase.auth(firebaseAppInstance);
                return true;
            } catch (err) {
                console.error('Firebase initialization failed:', err);
                setSyncStatus('Firebase initialization failed. Check the project configuration.', 'danger');
                return false;
            }
        }

        function getFirebaseBaseRef() {
            if (!firebaseDbInstance) return null;
            return AUTH_ROLE_MODE ? firebaseDbInstance.ref(AUTH_DATA_ROOT) : firebaseDbInstance.ref();
        }

        function getFirebaseCollectionRef(path) {
            const baseRef = getFirebaseBaseRef();
            return baseRef ? baseRef.child(path) : null;
        }

        function userRoleToSystemRole(role) {
            return String(role || '').toLowerCase() === 'admin' ? 'admin' : 'secondary';
        }

        function isCurrentFirebaseAdmin() {
            return !!(state.currentUser && state.currentUser.role === 'admin');
        }

        function setAuthStatus(message, tone = 'info') {
            const el = document.getElementById('authStatus');
            if (!el) return;
            el.className = 'auth-status' + (tone === 'danger' ? ' error' : tone === 'success' ? ' success' : '');
            el.textContent = message;
        }

        function setAuthButtonsLoading(isLoading) {
            ['authSignInBtn', 'authCreateBtn'].forEach(id => {
                const btn = document.getElementById(id);
                if (!btn) return;
                btn.disabled = !!isLoading;
                if (isLoading) {
                    if (!btn.dataset.originalText) btn.dataset.originalText = btn.textContent;
                    btn.textContent = 'Checking...';
                } else {
                    btn.textContent = btn.dataset.originalText || (id === 'authCreateBtn' ? 'Register as Requester' : 'Sign In');
                }
            });
        }

        function withTimeout(promise, ms, message) {
            let timeoutId = null;
            const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error(message || 'The request timed out.')), ms);
            });
            return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
        }

        function getFirebaseSetupHelpMessage(err) {
            const raw = String((err && (err.code || err.message)) || err || '').toLowerCase();
            if (raw.includes('configuration-not-found')) {
                return 'Firebase Authentication is not enabled for this project. Enable Authentication > Sign-in method > Email/Password, then reopen this file.';
            }
            if (raw.includes('permission_denied') || raw.includes('permission denied')) {
                return 'Firebase connected, but Realtime Database rules blocked the user profile. Add the fleetAuthUsers/fleetAuthApp rules, then try again.';
            }
            if (raw.includes('email-already-in-use')) {
                return 'That email already has an account. Click Sign In instead or contact the system administrator.';
            }
            if (raw.includes('network') || raw.includes('timed out') || raw.includes('timeout')) {
                return 'Firebase is taking too long to respond. Check internet, make sure Realtime Database was created, and verify the databaseURL is correct.';
            }
            return err && err.message ? err.message : 'Firebase sign-in failed. Check Authentication, Realtime Database, and rules.';
        }

        function updateAuthUserDisplay() {
            const chip = document.getElementById('authUserChip');
            const roleEl = document.getElementById('authUserRole');
            const emailEl = document.getElementById('authUserEmail');
            const user = state.currentUser || null;
            if (chip) chip.style.display = user ? '' : 'none';
            if (roleEl) roleEl.textContent = user ? `Role: ${user.role}` : 'Signed out';
            if (emailEl) emailEl.textContent = user ? user.email : '';
            document.querySelectorAll('.role-btn[data-role="admin"]').forEach(btn => {
                btn.classList.toggle('locked', AUTH_ROLE_MODE && !isCurrentFirebaseAdmin());
                btn.title = AUTH_ROLE_MODE && !isCurrentFirebaseAdmin() ? 'Admin role required' : '';
            });
        }

        async function loadOrCreateAuthProfile(user) {
            const profileRef = firebaseDbInstance.ref(AUTH_USER_ROOT + '/' + user.uid);
            const snap = await withTimeout(
                profileRef.once('value'),
                12000,
                'Timed out reading the user role profile from Realtime Database.'
            );
            let profile = snap.val();
            if (!profile) {
                profile = {
                    uid: user.uid,
                    email: user.email || '',
                    name: user.displayName || user.email || 'Fleet User',
                    role: 'requester',
                    active: true,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                };
                await withTimeout(
                    profileRef.set(profile),
                    12000,
                    'Timed out saving the user role profile. Check Realtime Database rules.'
                );
            }
            if (profile.active === false) {
                throw new Error('This account is inactive. Ask the fleet admin to activate it.');
            }
            return profile;
        }

        async function signInFleetUser(createAccount = false) {
            if (!initializeFirebaseBackend()) return;
            const email = cleanInput(document.getElementById('authEmail')?.value || '');
            const password = String(document.getElementById('authPassword')?.value || '');
            if (!email || !password) {
                setAuthStatus('Enter email and password first.', 'danger');
                return;
            }
            try {
                setAuthButtonsLoading(true);
                setAuthStatus(createAccount ? 'Registering requester account…' : 'Signing in…');
                manualAuthActionStarted = true;
                await firebaseAuthInstance.setPersistence(firebase.auth.Auth.Persistence.NONE);
                if (createAccount) {
                    await withTimeout(
                        firebaseAuthInstance.createUserWithEmailAndPassword(email, password),
                        15000,
                        'Requester registration timed out. Confirm Email/Password Auth is enabled and try again.'
                    );
                } else {
                    await withTimeout(
                        firebaseAuthInstance.signInWithEmailAndPassword(email, password),
                        15000,
                        'Sign-in timed out. Confirm Email/Password Auth is enabled and internet access is available.'
                    );
                }
            } catch (err) {
                console.error('Firebase authentication failed:', err);
                setAuthStatus(getFirebaseSetupHelpMessage(err), 'danger');
            } finally {
                setAuthButtonsLoading(false);
            }
        }

        async function signOutFleetUser(showCreateMessage = false) {
            if (firebaseAuthInstance) await firebaseAuthInstance.signOut();
            if (showCreateMessage) {
                setTimeout(() => {
                    setAuthStatus("Signed out. Please sign in using an authorized LGU account.");
                    document.getElementById("authEmail")?.focus();
                }, 250);
            }
        }

        function initializeAuthControls() {
            document.getElementById('authSignInBtn')?.addEventListener('click', () => signInFleetUser(false));
            document.getElementById('authCreateBtn')?.addEventListener('click', () => signInFleetUser(true));
            document.getElementById('authSignOutBtn')?.addEventListener('click', () => signOutFleetUser(false));
            document.getElementById('authCreateAnotherBtn')?.addEventListener('click', () => signOutFleetUser(true));
            ['authEmail', 'authPassword'].forEach(id => {
                document.getElementById(id)?.addEventListener('keydown', evt => {
                    if (evt.key === 'Enter') signInFleetUser(false);
                });
            });
        }

        async function startAuthGate() {
            initializeAuthControls();
            if (!initializeFirebaseBackend()) {
                setAuthStatus('Firebase failed to initialize. Check the Firebase SDK and config.', 'danger');
                return;
            }
            try {
                await firebaseAuthInstance.setPersistence(firebase.auth.Auth.Persistence.NONE);
            } catch (err) {
                console.error('Firebase persistence setup failed:', err);
                setAuthStatus('Firebase failed to set login persistence. Refresh and try again.', 'danger');
                return;
            }
            let firstAuthCheck = true;
            firebaseAuthInstance.onAuthStateChanged(async user => {
                try {
                    setAuthButtonsLoading(false);
                    if (firstAuthCheck && user && !manualAuthActionStarted) {
                        firstAuthCheck = false;
                        await firebaseAuthInstance.signOut();
                        authReadyUser = null;
                        state.currentUser = null;
                        firebaseRealtimeStarted = false;
                        document.body.classList.add('auth-required');
                        updateAuthUserDisplay();
                        setAuthStatus('Previous saved login was cleared. Please sign in again.');
                        return;
                    }
                    firstAuthCheck = false;
                    if (!user) {
                        authReadyUser = null;
                        state.currentUser = null;
                        firebaseRealtimeStarted = false;
                        document.body.classList.add('auth-required');
                        updateAuthUserDisplay();
                        setAuthStatus('Sign in to continue. New authorized personnel may register as requester.');
                        return;
                    }
                    setAuthStatus('Loading your role profile…');
                    const profile = await loadOrCreateAuthProfile(user);
                    authReadyUser = user;
                    state.currentUser = { uid: user.uid, email: user.email || profile.email || '', role: profile.role || 'requester', profile };
                    state.currentRole = userRoleToSystemRole(profile.role);
                    document.body.classList.remove('auth-required');
                    updateAuthUserDisplay();
                    setAuthStatus('Signed in successfully.', 'success');
                    if (!authBootstrapStarted) {
                        authBootstrapStarted = true;
                        setAuthStatus('Loading fleet data…');
                        await withTimeout(bootstrapFirebase(), 20000, 'Signed in, but loading fleet data timed out. Check Realtime Database rules and database URL.');
                    } else {
                        applyRoleVisibility();
                        renderAll();
                        await withTimeout(startFirebaseRealTime(), 20000, 'Signed in, but real-time sync timed out. Check Realtime Database rules and database URL.');
                    }
                } catch (err) {
                    console.error('Auth profile failed:', err);
                    setAuthStatus(getFirebaseSetupHelpMessage(err), 'danger');
                    await firebaseAuthInstance.signOut();
                }
            });
        }

        function cacheCurrentFirebaseState() {
            const snapshot = snapshotStatePayload();
            localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
            lastRemoteStateHash = getStatePayloadHash(snapshot);
        }

        function applyFirebasePathValue(path, value, options = {}) {
            const stateKey = FIREBASE_PATH_TO_STATE_KEY[path];
            if (!stateKey) return;
            const previousFlag = firebaseApplyingRemote;
            firebaseApplyingRemote = true;
            try {
                state[stateKey] = normalizeFirebaseCollection(value, stateKey);
                seedDefaults();
                repairScheduledRequestStatuses(false);
                cacheCurrentFirebaseState();
                if (!options.skipRender) renderAll();
            } finally {
                firebaseApplyingRemote = previousFlag;
            }
        }

        function applyFirebaseRootValue(rootValue, options = {}) {
            const root = rootValue || {};
            const previousFlag = firebaseApplyingRemote;
            firebaseApplyingRemote = true;
            try {
                Object.keys(FIREBASE_PATH_TO_STATE_KEY).forEach(path => {
                    const stateKey = FIREBASE_PATH_TO_STATE_KEY[path];
                    state[stateKey] = normalizeFirebaseCollection(root[path], stateKey);
                });
                seedDefaults();
                repairScheduledRequestStatuses(false);
                cacheCurrentFirebaseState();
                if (!options.skipRender) renderAll();
            } finally {
                firebaseApplyingRemote = previousFlag;
            }
        }

        async function writeFirebasePathNow(path) {
            if (firebaseApplyingRemote) return false;
            if (!firebaseDbInstance && !initializeFirebaseBackend()) return false;
            const stateKey = FIREBASE_PATH_TO_STATE_KEY[path];
            if (!stateKey) return false;
            const payload = encodeFirebaseValue(state[stateKey] || []);
            try {
                await getFirebaseCollectionRef(path).set(payload);
                lastSyncStamp = formatClockTime(new Date());
                setSyncStatus(`Firebase real-time sync saved at ${lastSyncStamp}.`, 'success');
                return true;
            } catch (err) {
                console.error('Firebase write failed:', err);
                setSyncStatus('Firebase write failed. Check Realtime Database rules and connection.', 'danger');
                return false;
            }
        }

        function queueFirebasePathWrite(path, delay = 120) {
            if (firebaseApplyingRemote) return;
            if (!path || !FIREBASE_PATH_TO_STATE_KEY[path]) return;
            clearTimeout(firebaseWriteTimers[path]);
            firebaseWriteTimers[path] = setTimeout(() => { writeFirebasePathNow(path); }, delay);
        }

        function queueFirebaseTableWrite(table, delay = 120) {
            const path = getFirebasePathFromTable(table);
            if (path) queueFirebasePathWrite(path, delay);
        }

        function queueFirebaseFullStateWrite(delay = 180) {
            if (firebaseApplyingRemote) return;
            Object.keys(FIREBASE_PATH_TO_STATE_KEY).forEach(path => queueFirebasePathWrite(path, delay));
        }

        async function writeFullStateToFirebaseNow() {
            if (!firebaseDbInstance && !initializeFirebaseBackend()) return false;
            const payload = {};
            Object.keys(FIREBASE_PATH_TO_STATE_KEY).forEach(path => {
                payload[path] = encodeFirebaseValue(state[FIREBASE_PATH_TO_STATE_KEY[path]] || []);
            });
            try {
                await getFirebaseBaseRef().update(payload);
                lastSyncStamp = formatClockTime(new Date());
                setSyncStatus(`Firebase initialized and saved at ${lastSyncStamp}.`, 'success');
                return true;
            } catch (err) {
                console.error('Firebase full-state write failed:', err);
                setSyncStatus('Firebase initial save failed. Check Realtime Database rules.', 'danger');
                return false;
            }
        }

        async function refreshFirebaseOnce(manual = false) {
            if (!firebaseDbInstance && !initializeFirebaseBackend()) return false;
            try {
                if (manual) setSyncStatus('Checking Firebase real-time data…', 'working');
                const snap = await getFirebaseBaseRef().once('value');
                applyFirebaseRootValue(snap.val() || {});
                lastSyncStamp = formatClockTime(new Date());
                setSyncStatus(manual ? `Firebase data refreshed at ${lastSyncStamp}.` : 'Firebase real-time data loaded.', 'success');
                return true;
            } catch (err) {
                console.error('Firebase refresh failed:', err);
                if (manual) setSyncStatus('Firebase refresh failed. Showing latest local data.', 'danger');
                return false;
            }
        }

        async function startFirebaseRealTime() {
            if (firebaseRealtimeStarted) return true;
            if (!initializeFirebaseBackend()) return false;

            try {
                const initialSnap = await getFirebaseBaseRef().once('value');
                const initialValue = initialSnap.val() || {};
                if (hasAnyFirebaseData(initialValue)) {
                    applyFirebaseRootValue(initialValue, { skipRender: false });
                } else if (hasAnyLocalOperationalData()) {
                    await writeFullStateToFirebaseNow();
                }

                Object.keys(FIREBASE_PATH_TO_STATE_KEY).forEach(path => {
                    getFirebaseCollectionRef(path).on('value', snap => {
                        applyFirebasePathValue(path, snap.val() || [], { skipRender: false });
                        setSyncStatus('Firebase Real-Time Connected', 'success');
                    }, err => {
                        console.error(`Firebase listener failed for ${path}:`, err);
                        setSyncStatus('Firebase listener failed. Check database rules.', 'danger');
                    });
                });

                firebaseRealtimeStarted = true;
                window.addEventListener('focus', () => refreshFirebaseOnce(false));
                setSyncStatus('Firebase Real-Time Connected', 'success');
                console.log('%c✅ Firebase Real-Time Sync is ACTIVE', 'color:#16a34a;font-weight:bold;font-size:15px');
                return true;
            } catch (err) {
                console.error('Firebase real-time startup failed:', err);
                setSyncStatus('Firebase startup failed. Check config, rules, and connection.', 'danger');
                return false;
            }
        }

        const originalQueueRecordUpsertForFirebase = queueRecordUpsert;
        queueRecordUpsert = function (table, record) {
            if (FIREBASE_KEEP_APPS_SCRIPT_BACKUP && typeof originalQueueRecordUpsertForFirebase === 'function') {
                originalQueueRecordUpsertForFirebase(table, record);
            }
            queueFirebaseTableWrite(table, 120);
        };
        window.queueRecordUpsert = queueRecordUpsert;

        const originalQueueRecordDeleteForFirebase = queueRecordDelete;
        queueRecordDelete = function (table, id) {
            if (FIREBASE_KEEP_APPS_SCRIPT_BACKUP && typeof originalQueueRecordDeleteForFirebase === 'function') {
                originalQueueRecordDeleteForFirebase(table, id);
            }
            queueFirebaseTableWrite(table, 180);
        };
        window.queueRecordDelete = queueRecordDelete;

        const originalPersistStateForFirebase = persistState;
        persistState = function (messageTargetId = null, messageText = '', type = 'success') {
            const result = originalPersistStateForFirebase(messageTargetId, messageText, type);
            queueFirebaseFullStateWrite(220);
            return result;
        };
        window.persistState = persistState;

        manualRefreshSharedState = async function () {
            if (!firebaseRealtimeStarted) {
                await startFirebaseRealTime();
                return;
            }
            await refreshFirebaseOnce(true);
        };
        window.manualRefreshSharedState = manualRefreshSharedState;

        async function bootstrapFirebase() {
            rememberLatestSharedBackendSettings();
            const cachedState = localStorage.getItem(STORAGE_KEY);
            if (cachedState) {
                try {
                    applyRemoteStatePayload(JSON.parse(cachedState));
                    repairScheduledRequestStatuses(false);
                } catch (err) {
                    // Ignore corrupt local cache and continue with safe defaults.
                }
            }
            seedDefaults();
            repairScheduledRequestStatuses(false);
            lastRemoteStateHash = getStatePayloadHash(snapshotStatePayload());
            resetPassengerNameBuilder();
            initializeRouteSelectors();
            ensureTrackingNumber();
            ensureRequestDateTime();
            ensureAutomaticBackups();
            renderAll();
            await startFirebaseRealTime();
            ensureTrackingNumber();
            ensureRequestDateTime();
        }

        document.querySelectorAll('.nav-btn').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
        document.querySelectorAll('.role-btn').forEach(btn => btn.addEventListener('click', () => switchRole(btn.dataset.role)));
        document.getElementById('requestForm').addEventListener('submit', addRequest);
        document.getElementById('printRequestFormBtn').addEventListener('click', printFastRequestPortal);
        document.getElementById('addTripStopBtn').addEventListener('click', addTripStop);
        document.getElementById('tripStopEntry').addEventListener('keydown', evt => {
            if (evt.key === 'Enter') {
                evt.preventDefault();
                addTripStop();
            }
        });
        document.getElementById('fromLocation').addEventListener('input', updateTripChainPreview);
        document.getElementById('toLocation').addEventListener('input', updateTripChainPreview);
        document.getElementById('scheduleForm').addEventListener('submit', addSchedule);
        document.getElementById('dispatchForm').addEventListener('submit', addDispatchLog);
        document.getElementById('vehicleForm').addEventListener('submit', addVehicle);
        document.getElementById('driverForm').addEventListener('submit', addDriver);
        document.getElementById('routeDistrict').addEventListener('change', event => populateRouteBarangays(event.target.value));
        document.getElementById('routeBarangay').addEventListener('change', syncRouteTakenField);
        document.getElementById('addRouteStopBtn').addEventListener('click', addRouteStop);
        document.getElementById('clearRouteStopsBtn').addEventListener('click', resetRouteChainBuilder);
        document.getElementById('seedBtn').addEventListener('click', seedSampleData);
        document.getElementById('resetBtn').addEventListener('click', resetAllData);
        document.getElementById('requestFormReset').addEventListener('click', () => {
            document.getElementById('requestForm').reset();
            resetPassengerNameBuilder();
            resetTripStopBuilder();
            initializeRouteSelectors();
            ensureRequestDateTime(true);
            ensureTrackingNumber();
        });
        ['requestTime', 'timeNeeded', 'timeIn', 'timeOut'].forEach(timeFieldId => {
            const field = document.getElementById(timeFieldId);
            if (field) {
                field.addEventListener('blur', () => {
                    if (timeFieldId === 'timeNeeded') {
                        normalizeTimeNeededFieldOrNow(field);
                    } else {
                        normalizeTimeFieldOrNow(field);
                    }
                });
            }
        });
        document.getElementById('addPassengerNameBtn').addEventListener('click', addPassengerName);
        document.getElementById('passengerNameEntry').addEventListener('keydown', evt => {
            if (evt.key === 'Enter') {
                evt.preventDefault();
                addPassengerName();
            }
        });
        const auditSearchInput = document.getElementById('auditSearch');
        if (auditSearchInput) auditSearchInput.addEventListener('input', debounce(() => { auditLogPage = 1; renderAuditLog(); }, 300));
        const exportAuditCsvBtn = document.getElementById('exportAuditCsvBtn');
        if (exportAuditCsvBtn) exportAuditCsvBtn.addEventListener('click', exportAuditLogCsv);
        const printAuditBtn = document.getElementById('printAuditBtn');
        if (printAuditBtn) printAuditBtn.addEventListener('click', printAuditLog);
        const auditPrevBtn = document.getElementById('auditPrevBtn');
        if (auditPrevBtn) auditPrevBtn.addEventListener('click', () => { auditLogPage = Math.max(1, auditLogPage - 1); renderAuditLog(); });
        const auditNextBtn = document.getElementById('auditNextBtn');
        if (auditNextBtn) auditNextBtn.addEventListener('click', () => { auditLogPage += 1; renderAuditLog(); });
        const deleteVisibleAuditBtn = document.getElementById('deleteVisibleAuditBtn');
        if (deleteVisibleAuditBtn) deleteVisibleAuditBtn.addEventListener('click', deleteVisibleAuditLogs);
        const backupSearchInput = document.getElementById('backupSearch');
        if (backupSearchInput) backupSearchInput.addEventListener('input', debounce(renderBackupArchive, 300));
        const createManualBackupBtn = document.getElementById('createManualBackupBtn');
        if (createManualBackupBtn) createManualBackupBtn.addEventListener('click', () => { createBackup('manual', 'Manual backup from Archive & Backup screen'); persistState('archiveAlert', 'Manual backup created and synced.', 'success'); });
        const exportFullJsonBtn = document.getElementById('exportFullJsonBtn');
        if (exportFullJsonBtn) exportFullJsonBtn.addEventListener('click', exportFullDataJson);
        const exportFullExcelBtn = document.getElementById('exportFullExcelBtn');
        if (exportFullExcelBtn) exportFullExcelBtn.addEventListener('click', exportFullDataExcel);
        function printDetailedSummaryReport() {
            const reportTab = document.getElementById('reports');
            const previousTabState = reportTab ? reportTab.classList.contains('active') : false;
            if (reportTab) reportTab.classList.add('active');
            document.body.classList.add('print-detailed-summary');
            const cleanup = () => {
                document.body.classList.remove('print-detailed-summary');
                if (reportTab && !previousTabState) reportTab.classList.remove('active');
                window.removeEventListener('afterprint', cleanup);
            };
            window.addEventListener('afterprint', cleanup);
            window.print();
            setTimeout(cleanup, 800);
        }

        const refreshBackupsBtn = document.getElementById('refreshBackupsBtn');
        if (refreshBackupsBtn) refreshBackupsBtn.addEventListener('click', () => { ensureAutomaticBackups(); renderBackupArchive(); showAlert('archiveAlert', 'Backup inventory refreshed.', 'info'); });
        const saveLatestDriveBackupBtn = document.getElementById('saveLatestDriveBackupBtn');
        if (saveLatestDriveBackupBtn) saveLatestDriveBackupBtn.addEventListener('click', saveLatestLocalBackupToDrive);
        const syncDriveBackupsBtn = document.getElementById('syncDriveBackupsBtn');
        if (syncDriveBackupsBtn) syncDriveBackupsBtn.addEventListener('click', syncLocalBackupsToDrive);
        const refreshDriveBackupsBtn = document.getElementById('refreshDriveBackupsBtn');
        if (refreshDriveBackupsBtn) refreshDriveBackupsBtn.addEventListener('click', () => refreshDriveBackups(true));
        document.getElementById('exportExcelBtn').addEventListener('click', exportSummaryToExcel);
        document.getElementById('scheduleRequestId').addEventListener('change', refreshScheduleAssignmentUi);
        document.getElementById('scheduleAssignMode').addEventListener('change', refreshScheduleAssignmentUi);
        document.getElementById('dispatchScheduleId').addEventListener('change', () => setDispatchOdometerStartFromSelectedSchedule(true));

        // --- 10/10 UPGRADE: Debounced live search to prevent stuttering ---
        document.getElementById('scheduleSearch').addEventListener('input', debounce(renderScheduleTable, 300));

        const manualSyncBtn = document.getElementById('manualSyncBtn');
        if (manualSyncBtn) manualSyncBtn.addEventListener('click', manualRefreshSharedState);
        document.getElementById('printReportBtn').addEventListener('click', () => window.print());
        const printDetailedSummaryBtn = document.getElementById('printDetailedSummaryBtn');
        if (printDetailedSummaryBtn) printDetailedSummaryBtn.addEventListener('click', printDetailedSummaryReport);
        document.getElementById('priorityPrevBtn').addEventListener('click', () => { prioritySummaryPage = Math.max(1, prioritySummaryPage - 1); renderReports(); });
        document.getElementById('priorityNextBtn').addEventListener('click', () => { prioritySummaryPage += 1; renderReports(); });
        document.getElementById('idlePrevBtn').addEventListener('click', () => { idleVehiclesPage = Math.max(1, idleVehiclesPage - 1); renderReports(); });
        document.getElementById('idleNextBtn').addEventListener('click', () => { idleVehiclesPage += 1; renderReports(); });
        document.getElementById('detailPrevBtn').addEventListener('click', () => { detailSummaryPage = Math.max(1, detailSummaryPage - 1); renderReports(); });
        document.getElementById('detailNextBtn').addEventListener('click', () => { detailSummaryPage += 1; renderReports(); });
        document.getElementById('dispatchPrevBtn').addEventListener('click', () => { dispatchEntriesPage = Math.max(1, dispatchEntriesPage - 1); renderDispatchLogs(); });
        document.getElementById('dispatchNextBtn').addEventListener('click', () => { dispatchEntriesPage += 1; renderDispatchLogs(); });
        document.getElementById('approvalNotePrevBtn').addEventListener('click', () => { approvalNotificationsPage = Math.max(1, approvalNotificationsPage - 1); renderApprovalQueue(); });
        document.getElementById('approvalNoteNextBtn').addEventListener('click', () => { approvalNotificationsPage += 1; renderApprovalQueue(); });

        // === Maintenance/UI Upgrade: collapsible admin panels and helper modal ===
        function createAppModal() {
            if (document.getElementById('appModalBackdrop')) return;
            const modal = document.createElement('div');
            modal.className = 'modal-backdrop';
            modal.id = 'appModalBackdrop';
            modal.innerHTML = `
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="appModalTitle">
          <h3 id="appModalTitle">System Guide</h3>
          <div class="modal-body" id="appModalBody"></div>
          <div class="modal-actions"><button type="button" class="btn btn-primary" id="appModalCloseBtn">Close</button></div>
        </div>`;
            document.body.appendChild(modal);
            modal.addEventListener('click', event => { if (event.target === modal) modal.classList.remove('show'); });
            document.getElementById('appModalCloseBtn').addEventListener('click', () => modal.classList.remove('show'));
        }

        function openSystemGuideModal() {
            createAppModal();
            document.getElementById('appModalTitle').textContent = 'Admin Workspace Guide';
            document.getElementById('appModalBody').innerHTML = `
        <p><strong>Cleaner admin workflow:</strong> admin cards are now collapsible, so users can focus on one task at a time without scrolling through every section.</p>
        <div class="module-map">
          <div class="mini-item"><strong>Approvals</strong><span class="muted">Review pending requests, add remarks, approve, or reject.</span></div>
          <div class="mini-item"><strong>Scheduling</strong><span class="muted">Assign a vehicle and driver, then monitor the live board.</span></div>
          <div class="mini-item"><strong>Dispatch</strong><span class="muted">Complete trips and record optional fuel, route, and odometer details.</span></div>
          <div class="mini-item"><strong>Reports</strong><span class="muted">Export detailed reports, chart dashboards, and Google Sheets chart setup data.</span></div>
        </div>`;
            document.getElementById('appModalBackdrop').classList.add('show');
        }

        function toggleAllAdminPanels(collapse) {
            document.querySelectorAll('.collapsible-card').forEach(card => card.classList.toggle('is-collapsed', !!collapse));
        }

        function makeCardCollapsible(card, fallbackTitle = 'Admin Panel') {
            if (!card || card.dataset.collapsibleReady === 'true') return;
            const titleEl = card.querySelector(':scope > h3, :scope > .section-header h2, :scope > .section-header h3');
            const title = titleEl ? titleEl.textContent.trim() : fallbackTitle;
            const body = document.createElement('div');
            body.className = 'collapsible-card-body';
            Array.from(card.childNodes).forEach(child => body.appendChild(child));
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'collapsible-card-toggle';
            btn.textContent = title || fallbackTitle;
            btn.addEventListener('click', () => card.classList.toggle('is-collapsed'));
            card.appendChild(btn);
            card.appendChild(body);
            if (titleEl) titleEl.classList.add('collapsible-original-title');
            card.classList.add('collapsible-card');
            card.dataset.collapsibleReady = 'true';
        }

        function initializeAdminUiEnhancements() {
            createAppModal();
            const adminTabs = ['approvals', 'schedule', 'dispatch', 'settings', 'reports', 'audit', 'archive'];
            adminTabs.forEach(tabId => {
                const tab = document.getElementById(tabId);
                if (!tab || tab.dataset.adminEnhanced === 'true') return;
                const header = tab.querySelector(':scope > .section-header');
                if (header) {
                    const bar = document.createElement('div');
                    bar.className = 'admin-command-bar admin-only hidden-by-role';
                    bar.innerHTML = `
            <div><div class="admin-command-title">Focused admin view</div><div class="admin-command-subtitle">Use collapsible panels to reduce scrolling and keep the workspace easier to maintain.</div></div>
            <div class="admin-command-actions">
              <button type="button" class="btn btn-secondary" onclick="toggleAllAdminPanels(false)">Expand Panels</button>
              <button type="button" class="btn btn-secondary" onclick="toggleAllAdminPanels(true)">Collapse Panels</button>
              <button type="button" class="btn btn-primary" onclick="openSystemGuideModal()">Admin Guide</button>
            </div>`;
                    header.insertAdjacentElement('afterend', bar);
                }
                tab.querySelectorAll(':scope > .card, :scope > .card-grid > .card').forEach((card, index) => makeCardCollapsible(card, 'Panel ' + (index + 1)));
                tab.dataset.adminEnhanced = 'true';
            });
            const reportsIntro = document.querySelector('#reports .section-header');
            if (reportsIntro && !document.getElementById('chartBackendNote')) {
                const note = document.createElement('div');
                note.id = 'chartBackendNote';
                note.className = 'maintenance-note';
                note.innerHTML = '<strong>Chart export upgrade:</strong> Excel receives chart-ready sheets and formula graphs. Google Sheets exports now include chart specs and an Apps Script Chart Setup sheet so a compatible backend can rebuild real native charts automatically.';
                reportsIntro.insertAdjacentElement('afterend', note);
            }
        }

        ensureTrackingNumber();
        ensureRequestDateTime();
        updateDashboardDigitalClock();
        setInterval(updateDashboardDigitalClock, 1000);
        if (AUTH_ROLE_MODE) {
            startAuthGate();
        } else {
            bootstrapFirebase();
        }
        initializeRouteSelectors();
        initializeAdminUiEnhancements();
        syncTripStopField([]);
        updateTripChainPreview();

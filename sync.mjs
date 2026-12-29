import { GoogleAuth } from "google-auth-library";

const BASE_ORIGIN = "https://www.sis.hawaii.edu:9350";
const BASE_API = `${BASE_ORIGIN}/crseavail/api`;
const CAMPUS_CODE = "KAU";
const TARGET_SHEET_TAB = "Processed_Courses";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

let SESSION_COOKIE = "";

// Active KCC subjects from sis.hawaii.edu:9350/crseavail/
const KCC_SUBJECTS = [
  "ACC", "AMT", "ART", "BIOL", "BLAW", "BOT", "BUS", "CARP", "CHEM", "CM",
  "CULN", "ECED", "ECON", "EIMT", "ENG", "ENT", "ETRO", "FENG", "HAW", "HDFS",
  "HIST", "HLTH", "HOST", "HWST", "ICS", "IS", "MARE", "MATH", "MGT", "MUS",
  "NURS", "PH", "PHIL", "PHYL", "PHYS", "PSY", "REL", "SCI", "SOC", "SP",
  "SSCI", "SSM", "WELD"
];

// Fallback Subject -> Division lookup if Banner divsCode is blank
const SUBJECT_DIVISION_MAP = {
  ACC: "BUS", BUS: "BUS", BLAW: "BUS", CULN: "BUS", ECON: "BUS", ENT: "BUS", HOST: "BUS", MGT: "BUS",
  AMT: "TT", CARP: "TT", EIMT: "TT", ETRO: "TT", FENG: "TT", WELD: "TT",
  NURS: "HLTH", HLTH: "HLTH", PH: "HLTH",
  BIOL: "SM", BOT: "SM", CHEM: "SM", ICS: "SM", MARE: "SM", MATH: "SM", PHYL: "SM", PHYS: "SM", SCI: "SM", SSM: "SM",
  ART: "LAH", CM: "LAH", ENG: "LAH", HAW: "LAH", HIST: "LAH", HWST: "LAH", MUS: "LAH", PHIL: "LAH", REL: "LAH", SP: "LAH",
  ECED: "SS", HDFS: "SS", PSY: "SS", SOC: "SS", SSCI: "SS"
};

const OUTPUT_HEADERS = [
  "Semester", "CRN", "Subject", "Course Number", "Section", "Division",
  "Status", "Cross-List Info", "Credits", "Room/Location", "Days",
  "Begin Time", "End Time", "Part of Term", "Section Start Date",
  "Section End Date", "Current Total Enrollment", "Cross-List Total Enrollment",
  "Total Seats Open", "Percent Full", "Primary Instructor First Name",
  "Primary Instructor Last Name", "Second Instructor First Name",
  "Second Instructor Last Name", "Third Instructor First Name",
  "Third Instructor Last Name", "Course Prereq", "Course Coreq",
  "Section Prereq", "Section Coreq", "Section Narrative", "Attributes"
];

function bannerTermToLabel(termCode) {
  const yr = Number(String(termCode).slice(0, 4));
  const suffix = String(termCode).slice(4);
  if (suffix === "30") return `Spring ${yr}`;
  if (suffix === "40") return `Summer ${yr}`;
  if (suffix === "10") return `Fall ${yr - 1}`;
  return String(termCode);
}

function getDefaultActiveTermCodes() {
  if (process.env.TARGET_TERMS && process.env.TARGET_TERMS.trim()) {
    return process.env.TARGET_TERMS.split(",").map(s => s.trim()).filter(Boolean);
  }
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();

  if (m <= 3 || (m === 4 && d <= 15)) return [`${y}30`];
  if (m === 4 || (m === 5 && d <= 18)) return [`${y}30`, `${y}40`, `${y + 1}10`];
  if (m <= 7 || (m === 8 && d <= 18)) return [`${y}40`, `${y + 1}10`];
  if (m <= 10 || (m === 11 && d <= 15)) return [`${y + 1}10`];
  if (m === 11 || (m === 12 && d <= 18)) return [`${y + 1}10`, `${y + 1}30`];
  return [`${y + 1}30`];
}

function unwrapList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    for (const key of ["data", "sections", "items", "results", "content", "rows", "records", "list"]) {
      if (Array.isArray(payload[key])) return payload[key];
    }
    const firstArray = Object.values(payload).find(Array.isArray);
    if (firstArray) return firstArray;
    const objValues = Object.values(payload).filter(v => v && typeof v === "object" && !Array.isArray(v));
    if (objValues.length > 0) return objValues;
  }
  return [];
}

async function initPortalSession() {
  try {
    const res = await fetch(`${BASE_ORIGIN}/crseavail/`, {
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent": USER_AGENT
      }
    });
    const setCookies = typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
    SESSION_COOKIE = setCookies
      .map(c => String(c).split(";")[0].trim())
      .filter(Boolean)
      .join("; ");
  } catch (err) {
    console.warn("Portal session warmup note:", err.message);
  }
}

async function fetchJson(endpoint, params) {
  const url = `${BASE_API}/${endpoint}?${new URLSearchParams(params).toString()}`;
  const headers = {
    Accept: "*/*",
    Referer: `${BASE_ORIGIN}/crseavail/${params.termCode}/${params.campusCode}/${params.subjectCode}`,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "User-Agent": USER_AGENT,
    "x-recaptcha-token": "undefined"
  };
  if (SESSION_COOKIE) {
    headers.Cookie = SESSION_COOKIE;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`${endpoint} (${params.termCode}/${params.subjectCode}) HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
  return res.json();
}

function splitInstructorName(rawName) {
  const s = String(rawName || "").trim();
  if (!s) return ["", ""];
  if (s.includes(",")) {
    const [last, first] = s.split(",").map(p => p.trim());
    return [first || "", last || ""];
  }
  const parts = s.split(/\s+/);
  if (parts.length === 1) return ["", parts[0]];
  return [parts.slice(0, -1).join(" "), parts[parts.length - 1]];
}

function formatBannerTime(rawTime) {
  const s = String(rawTime ?? "").trim();
  if (!s) return "";
  if (/[ap]m/i.test(s) || s.includes(":")) return s;
  const digits = s.padStart(4, "0");
  if (!/^\d{4}$/.test(digits)) return s;
  const hh = Number(digits.slice(0, 2));
  const mm = digits.slice(2, 4);
  if (hh === 0 && mm === "00") return "";
  const period = hh >= 12 ? "PM" : "AM";
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${mm} ${period}`;
}

function extractMeetingDays(m) {
  const direct = m.days ?? m.meetingDays ?? m.daysOfWeek ?? "";
  if (String(direct).trim()) return String(direct).trim();
  const flags = [
    m.sunDay,
    m.monDay,
    m.tueDay,
    m.wedDay,
    m.thuDay,
    m.friDay,
    m.satDay
  ]
    .map(v => String(v || "").trim())
    .filter(Boolean)
    .join("");
  return flags;
}

function extractReqLine(text, labelPattern) {
  const lines = String(text || "").split(/\r?\n/);
  const matched = lines
    .map(l => l.trim())
    .filter(l => labelPattern.test(l));
  return matched.join(" | ");
}

function indexByKey(arr, keyFn) {
  const map = new Map();
  for (const item of Array.isArray(arr) ? arr : []) {
    const k = keyFn(item);
    if (!k) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

let LOGGED_TIMED_MEETING = false;

async function fetchSubjectRows(termCode, subjectCode) {
  const params = { termCode, subjectCode, campusCode: CAMPUS_CODE };
  const [
    rawBase,
    rawCounts,
    rawDesc,
    rawNotes,
    rawAttrib,
    rawMeetings,
    rawCourses,
    rawPtrm,
    rawCourseDesc
  ] = await Promise.all([
    fetchJson("base-section", params),
    fetchJson("section-counts", params).catch(() => []),
    fetchJson("section-desc", params).catch(() => []),
    fetchJson("section-notes", params).catch(() => []),
    fetchJson("section-attrib", params).catch(() => []),
    fetchJson("meetings", params).catch(() => []),
    fetchJson("courses", params).catch(() => []),
    fetchJson("ptrm-dates", params).catch(() => []),
    fetchJson("course-desc", params).catch(() => [])
  ]);

  const baseSections = unwrapList(rawBase);
  const sectionCounts = unwrapList(rawCounts);
  const sectionDesc = unwrapList(rawDesc);
  const sectionNotes = unwrapList(rawNotes);
  const sectionAttrib = unwrapList(rawAttrib);
  const meetings = unwrapList(rawMeetings);
  const courses = unwrapList(rawCourses);
  const ptrmDates = unwrapList(rawPtrm);
  const courseDesc = unwrapList(rawCourseDesc);

  if (!LOGGED_TIMED_MEETING && meetings.length > 0) {
    const timed = meetings.find(m => m.bldgCode && m.bldgCode !== "ONLINE");
    if (timed) {
      console.log("Sample timed meeting record:", JSON.stringify(timed));
      if (courseDesc[0]) console.log("Sample course-desc record:", JSON.stringify(courseDesc[0]));
      LOGGED_TIMED_MEETING = true;
    }
  }

  const getCrn = r =>
    String(r.ssbsectCrn ?? r.crn ?? r.ssbsectCrn1 ?? r.sirasgnCrn ?? r.CRN ?? "").trim();
  const getCrsKey = r =>
    `${r.ssbsectSubjCode ?? r.subjCode ?? r.scbcrseSubjCode ?? subjectCode}-${r.ssbsectCrseNumb ?? r.crseNumb ?? r.scbcrseCrseNumb ?? ""}`;

  // Group base-section rows by CRN (UH returns one row per assigned instructor in SIRASGN)
  const sectionsByCrn = new Map();
  for (const row of baseSections) {
    const crn = getCrn(row);
    if (!crn) continue;
    if (!sectionsByCrn.has(crn)) {
      sectionsByCrn.set(crn, { primary: row, instructors: [] });
    }
    const entry = sectionsByCrn.get(crn);
    const first = String(row.spridenFirstName ?? "").trim();
    const last = String(row.spridenLastName ?? "").trim();
    if (first || last) {
      const exists = entry.instructors.some(i => i.first === first && i.last === last);
      if (!exists) {
        entry.instructors.push({
          first,
          last,
          isPrimary: String(row.sirasgnPrimaryInd ?? "").toUpperCase() === "Y"
        });
      }
    }
  }

  const countsByCrn = indexByKey(sectionCounts, getCrn);
  const descByCrn = indexByKey(sectionDesc, getCrn);
  const notesByCrn = indexByKey(sectionNotes, getCrn);
  const attribByCrn = indexByKey(sectionAttrib, getCrn);
  const meetingsByCrn = indexByKey(meetings, getCrn);
  const ptrmByCode = indexByKey(ptrmDates, r => String(r.ptrmCode ?? r.ssbsectPtrmCode ?? "").trim());
  const courseByCrn = indexByKey(courses, getCrn);
  const courseByCode = indexByKey(courses, getCrsKey);
  const courseDescByCrn = indexByKey(courseDesc, getCrn);
  const courseDescByCode = indexByKey(courseDesc, getCrsKey);

  const semLabel = bannerTermToLabel(termCode);
  const rows = [];

  for (const [crn, { primary: sec, instructors }] of sectionsByCrn.entries()) {
    const subj = String(sec.ssbsectSubjCode ?? sec.subjCode ?? subjectCode).trim();
    const crseNum = String(sec.ssbsectCrseNumb ?? sec.crseNumb ?? "").trim();
    const section = String(sec.ssbsectSeqNumb ?? sec.seqNumb ?? "").trim();

    const cKey = `${subj}-${crseNum}`;
    const cMeta = (courseByCrn.get(crn) || courseByCode.get(cKey) || [])[0] || {};
    const cDescMeta = (courseDescByCrn.get(crn) || courseDescByCode.get(cKey) || [])[0] || {};

    const division = String(cMeta.divsCode ?? SUBJECT_DIVISION_MAP[subj] ?? "").trim();

    const ssts = String(sec.ssbsectSstsCode ?? "A").trim().toUpperCase();
    const status = ssts === "A" ? "Active" : ssts;

    const cnt = (countsByCrn.get(crn) || [])[0] || {};
    const enrolled = Number(cnt.enrl ?? cnt.enrolled ?? 0);
    const openSeats = Number(cnt.seatsAvail ?? cnt.openSeats ?? 0);
    const maxCap = Number(cnt.maxEnrl ?? cnt.maxEnrollment ?? (enrolled + openSeats));
    const pctFull = maxCap > 0 ? Math.round((enrolled / maxCap) * 100) : 0;

    // Sort primary instructor first if SIRASGN primary indicator is present
    instructors.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));

    const mtgList = (meetingsByCrn.get(crn) || []).sort(
      (a, b) => Number(a.meetNo ?? 0) - Number(b.meetNo ?? 0)
    );

    const rooms = [...new Set(
      mtgList
        .map(m => [m.bldgCode ?? m.building, m.roomCode ?? m.room].filter(Boolean).join(" ").trim())
        .filter(Boolean)
    )].join(" / ");

    const days = mtgList
      .map(extractMeetingDays)
      .filter(Boolean)
      .join(" / ");

    const beginTime = formatBannerTime(mtgList[0]?.beginTime ?? mtgList[0]?.startTime ?? "");
    const endTime = formatBannerTime(mtgList[0]?.endTime ?? "");

    // Fallback to meeting-level instructors if base-section had none
    if (instructors.length === 0) {
      for (const m of mtgList) {
        const list = Array.isArray(m.instructors) ? m.instructors : [m.instructorName ?? m.instructor];
        for (const inst of list) {
          const name = typeof inst === "object" && inst !== null
            ? (inst.fullName || `${inst.firstName || ""} ${inst.lastName || ""}`.trim())
            : String(inst || "").trim();
          if (name) {
            const [f, l] = splitInstructorName(name);
            if (!instructors.some(i => i.first === f && i.last === l)) {
              instructors.push({ first: f, last: l, isPrimary: false });
            }
          }
        }
      }
    }

    const pInst = instructors[0] || { first: "", last: "" };
    const sInst = instructors[1] || { first: "", last: "" };
    const tInst = instructors[2] || { first: "", last: "" };

    const ptrm = String(cnt.ptrmCode ?? sec.ssbsectPtrmCode ?? "").trim();
    const ptrmInfo = (ptrmByCode.get(ptrm) || [])[0] || {};
    const startDate = String(mtgList[0]?.startDate ?? sec.startDate ?? ptrmInfo.startDate ?? "").trim();
    const endDate = String(mtgList[mtgList.length - 1]?.endDate ?? sec.endDate ?? ptrmInfo.endDate ?? "").trim();

    const credits =
      mtgList[0]?.creditHrSess ??
      cMeta.creditHrLow ??
      sec.creditHours ??
      "";

    const attrs = [...new Set(
      (attribByCrn.get(crn) || [])
        .map(a => String(a.attrCode ?? a.code ?? "").trim())
        .filter(Boolean)
    )].join(", ");

    const rawNotes = [
      ...(descByCrn.get(crn) || []).map(d => d.textNarrative ?? d.description ?? d.text ?? ""),
      ...(notesByCrn.get(crn) || []).map(n => n.textNarrative ?? n.note ?? n.text ?? n.comment ?? "")
    ].filter(Boolean);

    const narrative = rawNotes.join(" | ");
    const courseCatalogDesc = String(cDescMeta.textNarrative ?? cDescMeta.description ?? cDescMeta.prerequisites ?? "");

    const secPrereq = extractReqLine(narrative, /^prereq(?:uisite)?s?\s*:/i);
    const secCoreq = extractReqLine(narrative, /^coreq(?:uisite)?s?\s*:/i);
    const crsPrereq = extractReqLine(courseCatalogDesc, /^prereq(?:uisite)?s?\s*:/i) || String(cMeta.prereqText ?? "");
    const crsCoreq = extractReqLine(courseCatalogDesc, /^coreq(?:uisite)?s?\s*:/i) || String(cMeta.coreqText ?? "");

    rows.push([
      semLabel,
      crn,
      subj,
      crseNum,
      section,
      division,
      status,
      String(sec.ssbsectXlstGroup ?? cnt.xlstGroup ?? ""),
      credits,
      rooms || "TBA",
      days || "TBA",
      beginTime,
      endTime,
      ptrm,
      startDate,
      endDate,
      enrolled,
      cnt.xlstEnrl ?? cnt.xlstEnrolled ?? "",
      openSeats,
      `${pctFull}%`,
      pInst.first,
      pInst.last,
      sInst.first,
      sInst.last,
      tInst.first,
      tInst.last,
      crsPrereq,
      crsCoreq,
      secPrereq,
      secCoreq,
      narrative,
      attrs
    ]);
  }

  return rows;
}

async function writeRowsToGoogleSheet(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("Aborting Google Sheet write because 0 rows were fetched (existing sheet data preserved).");
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const rawCreds = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!sheetId || !rawCreds) {
    throw new Error("Missing GOOGLE_SHEET_ID or GOOGLE_SERVICE_ACCOUNT_JSON environment variable.");
  }

  const auth = new GoogleAuth({
    credentials: JSON.parse(rawCreds),
    scopes: ["https://www.googleapis.com/auth/spreadsheets"]
  });
  const client = await auth.getClient();

  const encodedTab = encodeURIComponent(TARGET_SHEET_TAB);
  await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}:clear`,
    method: "POST"
  });

  const allValues = [OUTPUT_HEADERS, ...rows];
  await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}!A1?valueInputOption=USER_ENTERED`,
    method: "PUT",
    data: {
      range: `${TARGET_SHEET_TAB}!A1`,
      majorDimension: "ROWS",
      values: allValues
    }
  });
}

async function main() {
  const terms = getDefaultActiveTermCodes();
  console.log(`Starting KCC sync for terms: ${terms.join(", ")}`);
  await initPortalSession();

  const allRows = [];

  for (const termCode of terms) {
    let firstRows;
    try {
      firstRows = await fetchSubjectRows(termCode, KCC_SUBJECTS[0]);
      allRows.push(...firstRows);
    } catch (err) {
      console.warn(`Skipping term ${termCode}: ${err.message}`);
      continue;
    }

    const remainingSubjects = KCC_SUBJECTS.slice(1);
    for (let i = 0; i < remainingSubjects.length; i += 6) {
      const batch = remainingSubjects.slice(i, i + 6);
      const batchResults = await Promise.all(
        batch.map(subj =>
          fetchSubjectRows(termCode, subj).catch(err => {
            console.warn(`Skipping ${termCode}/${subj}: ${err.message}`);
            return [];
          })
        )
      );
      batchResults.forEach(r => allRows.push(...r));
    }
  }

  console.log(`Fetched ${allRows.length} total sections. Writing to Google Sheet...`);
  await writeRowsToGoogleSheet(allRows);
  console.log("Sync complete.");
}

main().catch(err => {
  console.error("Sync failed:", err.message);
  process.exit(1);
});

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

// Subject -> KCC Division lookup
const SUBJECT_DIVISION_MAP = {
  ACC: "Business & Hospitality", BUS: "Business & Hospitality",
  BLAW: "Business & Hospitality", CULN: "Business & Hospitality",
  ECON: "Business & Hospitality", ENT: "Business & Hospitality",
  HOST: "Business & Hospitality", MGT: "Business & Hospitality",
  AMT: "Trade Technology", CARP: "Trade Technology",
  EIMT: "Trade Technology", ETRO: "Trade Technology",
  FENG: "Trade Technology", WELD: "Trade Technology",
  NURS: "Health Education", HLTH: "Health Education", PH: "Health Education",
  BIOL: "Science & Mathematics", BOT: "Science & Mathematics",
  CHEM: "Science & Mathematics", ICS: "Science & Mathematics",
  MARE: "Science & Mathematics", MATH: "Science & Mathematics",
  PHYL: "Science & Mathematics", PHYS: "Science & Mathematics",
  SCI: "Science & Mathematics", SSM: "Science & Mathematics",
  ART: "Language, Arts & Humanities", CM: "Language, Arts & Humanities",
  ENG: "Language, Arts & Humanities", HAW: "Language, Arts & Humanities",
  HIST: "Language, Arts & Humanities", HWST: "Language, Arts & Humanities",
  MUS: "Language, Arts & Humanities", PHIL: "Language, Arts & Humanities",
  REL: "Language, Arts & Humanities", SP: "Language, Arts & Humanities",
  ECED: "Social Sciences", HDFS: "Social Sciences",
  PSY: "Social Sciences", SOC: "Social Sciences", SSCI: "Social Sciences"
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
    throw new Error(`${endpoint} (${params.termCode}/${params.subjectCode}) HTTP ${res.status}: ${errText.slice(0, 400)}`);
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

async function fetchSubjectRows(termCode, subjectCode, logSampleKeys = false) {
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

  if (logSampleKeys) {
    console.log(
      "Raw base-section shape:",
      Array.isArray(rawBase) ? "array" : typeof rawBase,
      rawBase && typeof rawBase === "object" && !Array.isArray(rawBase) ? Object.keys(rawBase) : ""
    );
    if (baseSections[0]) console.log("Sample base-section record:", JSON.stringify(baseSections[0]));
    if (sectionCounts[0]) console.log("Sample section-counts record:", JSON.stringify(sectionCounts[0]));
    if (meetings[0]) console.log("Sample meetings record:", JSON.stringify(meetings[0]));
    if (ptrmDates[0]) console.log("Sample ptrm-dates record:", JSON.stringify(ptrmDates[0]));
    if (sectionAttrib[0]) console.log("Sample section-attrib record:", JSON.stringify(sectionAttrib[0]));
    if (sectionNotes[0]) console.log("Sample section-notes record:", JSON.stringify(sectionNotes[0]));
    if (courses[0]) console.log("Sample courses record:", JSON.stringify(courses[0]));
  }

  const crnKey = r => String(r.crn ?? r.CRN ?? r.crnNumb ?? r.sectionCrn ?? r.id ?? "").trim();
  const crsKey = r => `${r.subjectCode ?? r.subjCode ?? subjectCode}-${r.courseNumber ?? r.crseNumb ?? ""}`;

  const countsByCrn = indexByKey(sectionCounts, crnKey);
  const descByCrn = indexByKey(sectionDesc, crnKey);
  const notesByCrn = indexByKey(sectionNotes, crnKey);
  const attribByCrn = indexByKey(sectionAttrib, crnKey);
  const meetingsByCrn = indexByKey(meetings, crnKey);
  const ptrmByCode = indexByKey(ptrmDates, r => String(r.ptrmCode ?? r.partOfTerm ?? "").trim());
  const courseByCode = indexByKey(courses, crsKey);
  const courseDescByCode = indexByKey(courseDesc, crsKey);

  const semLabel = bannerTermToLabel(termCode);
  const rows = [];

  for (const sec of baseSections) {
    const crn = crnKey(sec);
    if (!crn) continue;

    const subj = String(sec.subjectCode ?? sec.subjCode ?? subjectCode).trim();
    const crseNum = String(sec.courseNumber ?? sec.crseNumb ?? "").trim();
    const section = String(sec.seqNumb ?? sec.section ?? sec.sectionNumber ?? "").trim();
    const division = SUBJECT_DIVISION_MAP[subj] || "Other";

    const cnt = (countsByCrn.get(crn) || [])[0] || {};
    const enrolled = Number(cnt.enrolled ?? cnt.actualEnrollment ?? cnt.seatsFilled ?? 0);
    const openSeats = Number(cnt.seatsAvail ?? cnt.seatsAvailable ?? cnt.openSeats ?? 0);
    const maxCap = Number(cnt.maxEnrollment ?? cnt.capacity ?? (enrolled + openSeats));
    const pctFull = maxCap > 0 ? Math.round((enrolled / maxCap) * 100) : 0;

    const mtgList = meetingsByCrn.get(crn) || [];
    const rooms = [...new Set(mtgList.map(m =>
      [m.bldgCode ?? m.building, m.roomCode ?? m.room].filter(Boolean).join(" ").trim()
    ).filter(Boolean))].join(" / ");
    const days = mtgList.map(m => m.days ?? m.meetingDays ?? "").filter(Boolean).join(" / ");
    const beginTime = (mtgList[0]?.beginTime ?? mtgList[0]?.startTime ?? "").toString();
    const endTime = (mtgList[0]?.endTime ?? "").toString();

    const rawInstructors = [];
    for (const m of mtgList) {
      const list = Array.isArray(m.instructors) ? m.instructors : [m.instructorName ?? m.instructor];
      for (const inst of list) {
        const name = typeof inst === "object" && inst !== null
          ? (inst.fullName || `${inst.firstName || ""} ${inst.lastName || ""}`.trim())
          : String(inst || "").trim();
        if (name && !rawInstructors.includes(name)) rawInstructors.push(name);
      }
    }
    const [pFirst, pLast] = splitInstructorName(rawInstructors[0]);
    const [sFirst, sLast] = splitInstructorName(rawInstructors[1]);
    const [tFirst, tLast] = splitInstructorName(rawInstructors[2]);

    const ptrm = String(sec.ptrmCode ?? sec.partOfTerm ?? "").trim();
    const ptrmInfo = (ptrmByCode.get(ptrm) || [])[0] || {};
    const startDate = String(sec.startDate ?? ptrmInfo.startDate ?? "").trim();
    const endDate = String(sec.endDate ?? ptrmInfo.endDate ?? "").trim();

    const attrs = (attribByCrn.get(crn) || [])
      .map(a => a.attrCode ?? a.attributeCode ?? a.code ?? "")
      .filter(Boolean)
      .join(", ");

    const narrative = [
      ...(descByCrn.get(crn) || []).map(d => d.description ?? d.text ?? ""),
      ...(notesByCrn.get(crn) || []).map(n => n.note ?? n.text ?? n.comment ?? "")
    ].filter(Boolean).join(" | ");

    const cKey = `${subj}-${crseNum}`;
    const cMeta = (courseByCode.get(cKey) || [])[0] || {};
    const cDescMeta = (courseDescByCode.get(cKey) || [])[0] || {};

    rows.push([
      semLabel,
      crn,
      subj,
      crseNum,
      section,
      division,
      "Active",
      String(sec.crossListGroup ?? cnt.xlstGroup ?? ""),
      sec.creditHours ?? sec.credits ?? cMeta.creditHours ?? "",
      rooms || "TBA",
      days || "TBA",
      beginTime,
      endTime,
      ptrm,
      startDate,
      endDate,
      enrolled,
      cnt.xlstEnrolled ?? "",
      openSeats,
      `${pctFull}%`,
      pFirst,
      pLast,
      sFirst,
      sLast,
      tFirst,
      tLast,
      String(cMeta.prereqText ?? cDescMeta.prerequisites ?? ""),
      String(cMeta.coreqText ?? cDescMeta.corequisites ?? ""),
      String(sec.sectionPrereq ?? ""),
      String(sec.sectionCoreq ?? ""),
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
  let loggedSample = false;

  for (const termCode of terms) {
    let firstRows;
    try {
      firstRows = await fetchSubjectRows(termCode, KCC_SUBJECTS[0], !loggedSample);
      loggedSample = true;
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
          fetchSubjectRows(termCode, subj, false).catch(err => {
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

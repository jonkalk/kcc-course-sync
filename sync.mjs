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

// Canonicalize semester labels ("Spring 2027" and "S27" -> "202730") for safe matching
function canonicalSemesterKey(label) {
  const s = String(label || "").trim();
  if (/^\d{6}$/.test(s)) return s;

  let m = s.match(/^(Spring|Summer|Fall)\s+(\d{4})$/i);
  if (m) {
    const season = m[1].toLowerCase();
    const yr = Number(m[2]);
    if (season === "spring") return `${yr}30`;
    if (season === "summer") return `${yr}40`;
    if (season === "fall") return `${yr + 1}10`;
  }

  m = s.match(/^(S|SP|SU|SM|F|FA)(\d{2})$/i);
  if (m) {
    const code = m[1].toUpperCase();
    const yr = 2000 + Number(m[2]);
    if (code === "S" || code === "SP") return `${yr}30`;
    if (code === "SU" || code === "SM") return `${yr}40`;
    if (code === "F" || code === "FA") return `${yr + 1}10`;
  }
  return s.toLowerCase();
}

function getCandidateTermCodes() {
  if (process.env.TARGET_TERMS && process.env.TARGET_TERMS.trim()) {
    return process.env.TARGET_TERMS.split(",").map(s => s.trim()).filter(Boolean);
  }

  // Generate current and upcoming Banner terms (unpublished future terms skip automatically)
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();

  const candidates = [];
  // Spring y ends mid-May
  if (m < 5 || (m === 5 && d <= 18)) candidates.push(`${y}30`);
  // Summer y ends mid-August
  if (m < 8 || (m === 8 && d <= 18)) candidates.push(`${y}40`);
  // Fall y (Banner code (y+1)10) ends mid-December
  if (m < 12 || (m === 12 && d <= 18)) candidates.push(`${y + 1}10`);
  // Next academic year terms
  candidates.push(`${y + 1}30`, `${y + 1}40`, `${y + 2}10`);

  return candidates;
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
    throw new Error(`${endpoint} (${params.termCode}/${params.subjectCode}) HTTP ${res.status}: ${errText.slice(0, 250)}`);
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

function addUniqueInstructor(list, first, last, isPrimary = false) {
  const f = String(first || "").trim();
  const l = String(last || "").trim();
  if (!f && !l) return;
  const existing = list.find(i => i.first.toLowerCase() === f.toLowerCase() && i.last.toLowerCase() === l.toLowerCase());
  if (existing) {
    if (isPrimary) existing.isPrimary = true;
    return;
  }
  list.push({ first: f, last: l, isPrimary: Boolean(isPrimary) });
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
  return [m.sunDay, m.monDay, m.tueDay, m.wedDay, m.thuDay, m.friDay, m.satDay]
    .map(v => String(v || "").trim())
    .filter(Boolean)
    .join("");
}

function extractReqLine(text, labelPattern) {
  return String(text || "")
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => labelPattern.test(l))
    .join(" | ");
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

async function fetchSubjectSectionObjects(termCode, subjectCode) {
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

  const getCrn = r =>
    String(r.ssbsectCrn ?? r.crn ?? r.ssbsectCrn1 ?? r.sirasgnCrn ?? r.CRN ?? "").trim();
  const getCrsKey = r =>
    `${r.ssbsectSubjCode ?? r.subjCode ?? r.scbcrseSubjCode ?? subjectCode}-${r.ssbsectCrseNumb ?? r.crseNumb ?? r.scbcrseCrseNumb ?? ""}`;

  const sectionsByCrn = new Map();
  for (const row of baseSections) {
    const crn = getCrn(row);
    if (!crn) continue;
    if (!sectionsByCrn.has(crn)) {
      sectionsByCrn.set(crn, { primary: row, instructors: [] });
    }
    const entry = sectionsByCrn.get(crn);
    addUniqueInstructor(
      entry.instructors,
      row.spridenFirstName,
      row.spridenLastName,
      String(row.sirasgnPrimaryInd ?? "").toUpperCase() === "Y"
    );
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
  const objects = [];

  for (const [crn, { primary: sec, instructors }] of sectionsByCrn.entries()) {
    const subj = String(sec.ssbsectSubjCode ?? sec.subjCode ?? subjectCode).trim();
    const crseNum = String(sec.ssbsectCrseNumb ?? sec.crseNumb ?? "").trim();
    const baseCourseAlias = String(sec.scrcalsCrseAlias ?? crseNum).trim();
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

    const mtgList = (meetingsByCrn.get(crn) || []).sort(
      (a, b) => Number(a.meetNo ?? 0) - Number(b.meetNo ?? 0)
    );

    // Also inspect meetings records for any secondary/co-instructors
    for (const m of mtgList) {
      if (m.spridenFirstName || m.spridenLastName) {
        addUniqueInstructor(
          instructors,
          m.spridenFirstName,
          m.spridenLastName,
          String(m.sirasgnPrimaryInd ?? "").toUpperCase() === "Y"
        );
      }
      const list = Array.isArray(m.instructors) ? m.instructors : [m.instructorName ?? m.instructor];
      for (const inst of list) {
        if (!inst) continue;
        if (typeof inst === "object") {
          const [f, l] = inst.firstName || inst.lastName
            ? [inst.firstName, inst.lastName]
            : splitInstructorName(inst.fullName);
          addUniqueInstructor(instructors, f, l, Boolean(inst.isPrimary));
        } else {
          const [f, l] = splitInstructorName(inst);
          addUniqueInstructor(instructors, f, l, false);
        }
      }
    }

    instructors.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));

    const rooms = [...new Set(
      mtgList
        .map(m => [m.bldgCode ?? m.building, m.roomCode ?? m.room].filter(Boolean).join(" ").trim())
        .filter(Boolean)
    )].join(" / ");

    const days = mtgList.map(extractMeetingDays).filter(Boolean).join(" / ");
    const beginTime = formatBannerTime(mtgList[0]?.beginTime ?? mtgList[0]?.startTime ?? "");
    const endTime = formatBannerTime(mtgList[0]?.endTime ?? "");

    const ptrm = String(cnt.ptrmCode ?? sec.ssbsectPtrmCode ?? "").trim();
    const ptrmInfo = (ptrmByCode.get(ptrm) || [])[0] || {};
    const startDate = String(mtgList[0]?.startDate ?? sec.startDate ?? ptrmInfo.startDate ?? "").trim();
    const endDate = String(mtgList[mtgList.length - 1]?.endDate ?? sec.endDate ?? ptrmInfo.endDate ?? "").trim();

    const credits = Number(
      mtgList[0]?.creditHrSess ?? cMeta.creditHrLow ?? sec.creditHours ?? 0
    ) || "";

    const attrs = [...new Set(
      (attribByCrn.get(crn) || [])
        .map(a => String(a.attrCode ?? a.code ?? "").trim())
        .filter(Boolean)
    )].join(", ");

    const narrative = [
      ...(descByCrn.get(crn) || []).map(d => d.textNarrative ?? d.description ?? d.text ?? ""),
      ...(notesByCrn.get(crn) || []).map(n => n.textNarrative ?? n.note ?? n.text ?? n.comment ?? "")
    ].filter(Boolean).join(" | ");

    const courseCatalogDesc = String(cDescMeta.textNarrative ?? cDescMeta.description ?? cDescMeta.prerequisites ?? "");
    const secPrereq = extractReqLine(narrative, /^prereq(?:uisite)?s?\s*:/i);
    const secCoreq = extractReqLine(narrative, /^coreq(?:uisite)?s?\s*:/i);
    const crsPrereq = extractReqLine(courseCatalogDesc, /^prereq(?:uisite)?s?\s*:/i) || String(cMeta.prereqText ?? "");
    const crsCoreq = extractReqLine(courseCatalogDesc, /^coreq(?:uisite)?s?\s*:/i) || String(cMeta.coreqText ?? "");

    objects.push({
      termCode,
      semLabel,
      crn,
      subj,
      crseNum,
      baseCourseAlias,
      section,
      division,
      status,
      explicitXlstGroup: String(sec.ssbsectXlstGroup ?? cnt.xlstGroup ?? "").trim(),
      explicitXlstEnrl: cnt.xlstEnrl ?? cnt.xlstEnrolled ?? "",
      credits,
      rooms: rooms || "TBA",
      days: days || "TBA",
      beginTime,
      endTime,
      ptrm,
      startDate,
      endDate,
      enrolled,
      openSeats,
      maxCap,
      pctFull,
      instructors,
      crsPrereq,
      crsCoreq,
      secPrereq,
      secCoreq,
      narrative,
      attrs
    });
  }

  return objects;
}

// Reconstruct cross-listed course clusters within a single semester
function reconstructCrossListsForTerm(termSections) {
  const n = termSections.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const crnToIdx = new Map();
  const courseToIndices = new Map();
  termSections.forEach((sec, idx) => {
    crnToIdx.set(sec.crn, idx);
    for (const code of new Set([`${sec.subj} ${sec.crseNum}`, `${sec.subj} ${sec.baseCourseAlias}`])) {
      if (!courseToIndices.has(code)) courseToIndices.set(code, []);
      courseToIndices.get(code).push(idx);
    }
  });

  // 1. Explicit cross-list group code if present
  const byExplicitGroup = new Map();
  termSections.forEach((sec, idx) => {
    if (!sec.explicitXlstGroup) return;
    if (!byExplicitGroup.has(sec.explicitXlstGroup)) byExplicitGroup.set(sec.explicitXlstGroup, []);
    byExplicitGroup.get(sec.explicitXlstGroup).push(idx);
  });
  for (const group of byExplicitGroup.values()) {
    for (let i = 1; i < group.length; i++) union(group[0], group[i]);
  }

  // 2. Narrative cross-list mentions ("cross-listed with HWST 270" or same-course dual format)
  termSections.forEach((sec, idx) => {
    const narr = sec.narrative;
    if (!/cross[\s-]?list/i.test(narr)) return;

    const xlSentences = narr
      .split(/[.!\n|]+/)
      .filter(s => /cross[\s-]?list/i.test(s))
      .join(" ");

    // Match referenced CRNs (5-digit numbers)
    for (const m of xlSentences.matchAll(/\b(\d{5})\b/g)) {
      const targetIdx = crnToIdx.get(m[1]);
      if (targetIdx !== undefined && targetIdx !== idx) union(idx, targetIdx);
    }

    // Match referenced Subject + Course Number (e.g., "HWST 270" or "ACC 132")
    for (const m of xlSentences.matchAll(/\b([A-Z]{2,5})\s+(\d{3}[A-Z0-9]?)\b/g)) {
      const code = `${m[1]} ${m[2]}`;
      const candidates = courseToIndices.get(code) || [];
      for (const cIdx of candidates) {
        if (cIdx === idx) continue;
        const other = termSections[cIdx];
        const sameInst =
          sec.instructors[0]?.last &&
          sec.instructors[0].last.toLowerCase() === other.instructors[0]?.last?.toLowerCase();
        const sharedSeatPool =
          sec.maxCap > 0 &&
          sec.maxCap === other.maxCap &&
          sec.openSeats === other.openSeats &&
          sec.enrolled + sec.openSeats < sec.maxCap;
        if (sameInst || sharedSeatPool || candidates.length === 1) {
          union(idx, cIdx);
        }
      }
    }
  });

  // 3. Banner shared-cap signature: enrl + seatsAvail < maxEnrl with matching maxCap, openSeats, & instructor/time
  const poolBuckets = new Map();
  termSections.forEach((sec, idx) => {
    if (sec.maxCap > 0 && sec.enrolled + sec.openSeats < sec.maxCap) {
      const key = `${sec.ptrm}||${sec.maxCap}||${sec.openSeats}`;
      if (!poolBuckets.has(key)) poolBuckets.set(key, []);
      poolBuckets.get(key).push(idx);
    }
  });

  for (const bucket of poolBuckets.values()) {
    if (bucket.length < 2) continue;
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = termSections[bucket[i]];
        const b = termSections[bucket[j]];
        const sameInst =
          a.instructors[0]?.last &&
          a.instructors[0].last.toLowerCase() === b.instructors[0]?.last?.toLowerCase();
        const sameTimedSlot =
          a.beginTime &&
          a.beginTime === b.beginTime &&
          a.endTime === b.endTime &&
          a.days === b.days;
        const exactSumMatch =
          bucket.length === 2 && a.enrolled + b.enrolled === a.maxCap - a.openSeats;

        if ((sameInst && (sameTimedSlot || a.rooms === "ONLINE" || b.rooms === "ONLINE")) || exactSumMatch) {
          union(bucket[i], bucket[j]);
        }
      }
    }
  }

  // Build final cross-list labels and combined enrollments per cluster
  const clusters = new Map();
  termSections.forEach((_, idx) => {
    const root = find(idx);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(idx);
  });

  let xlCounter = 1;
  for (const indices of clusters.values()) {
    if (indices.length < 2) continue;
    indices.sort((a, b) => termSections[a].crn.localeCompare(termSections[b].crn));

    const code = termSections[indices[0]].explicitXlstGroup || `XL${String(xlCounter++).padStart(2, "0")}`;
    const partnerSummary = indices
      .map(i => {
        const s = termSections[i];
        return `${s.subj} ${s.baseCourseAlias}-${s.section} [${s.crn}]`;
      })
      .join(" / ");
    const combinedEnrl = indices.reduce((sum, i) => sum + termSections[i].enrolled, 0);

    for (const i of indices) {
      termSections[i].crossListInfo = `${code}: ${partnerSummary}`;
      termSections[i].crossListTotalEnrl = combinedEnrl;
    }
  }
}

function sectionToSheetRow(sec) {
  const pInst = sec.instructors[0] || { first: "", last: "" };
  const sInst = sec.instructors[1] || { first: "", last: "" };
  const tInst = sec.instructors[2] || { first: "", last: "" };

  return [
    sec.semLabel,
    sec.crn,
    sec.subj,
    sec.crseNum,
    sec.section,
    sec.division,
    sec.status,
    sec.crossListInfo || "",
    sec.credits,
    sec.rooms,
    sec.days,
    sec.beginTime,
    sec.endTime,
    sec.ptrm,
    sec.startDate,
    sec.endDate,
    sec.enrolled,
    sec.crossListTotalEnrl !== undefined ? sec.crossListTotalEnrl : sec.explicitXlstEnrl,
    sec.openSeats,
    `${sec.pctFull}%`,
    pInst.first,
    pInst.last,
    sInst.first,
    sInst.last,
    tInst.first,
    tInst.last,
    sec.crsPrereq,
    sec.crsCoreq,
    sec.secPrereq,
    sec.secCoreq,
    sec.narrative,
    sec.attrs
  ];
}

async function writeRowsToGoogleSheet(newRows, gatheredTermCodes) {
  if (!Array.isArray(newRows) || newRows.length === 0) {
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

  // 1. Read existing sheet values & sheetId so other terms are preserved
  const metaRes = await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets(properties(sheetId,title))`,
    method: "GET"
  });
  const targetSheetProps = (metaRes.data.sheets || [])
    .map(s => s.properties)
    .find(p => p && p.title === TARGET_SHEET_TAB);

  let existingRows = [];
  try {
    const getRes = await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}`,
      method: "GET"
    });
    existingRows = Array.isArray(getRes.data.values) ? getRes.data.values : [];
  } catch (err) {
    console.warn("Could not read existing rows (starting fresh):", err.message);
  }

  const replacedCanonicalTerms = new Set(gatheredTermCodes.map(canonicalSemesterKey));
  const preservedDataRows = [];

  if (existingRows.length > 1) {
    const existingHeaders = existingRows[0];
    const semColIdx = Math.max(0, existingHeaders.findIndex(h => String(h || "").trim().toLowerCase() === "semester"));
    for (let r = 1; r < existingRows.length; r++) {
      const row = existingRows[r];
      if (!row || row.length === 0) continue;
      const rowTermKey = canonicalSemesterKey(row[semColIdx]);
      if (!replacedCanonicalTerms.has(rowTermKey)) {
        // Pad row to 32 columns if needed
        const padded = OUTPUT_HEADERS.map((_, idx) => (row[idx] !== undefined ? row[idx] : ""));
        preservedDataRows.push(padded);
      }
    }
  }

  console.log(
    `Preserving ${preservedDataRows.length} rows from other semesters; writing ${newRows.length} updated rows.`
  );

  const combinedValues = [OUTPUT_HEADERS, ...preservedDataRows, ...newRows];

  // 2. Clear and write merged rows
  await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}:clear`,
    method: "POST"
  });

  await client.request({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodedTab}!A1?valueInputOption=USER_ENTERED`,
    method: "PUT",
    data: {
      range: `${TARGET_SHEET_TAB}!A1`,
      majorDimension: "ROWS",
      values: combinedValues
    }
  });

  // 3. Enforce explicit number & text formats so Google Sheets never converts enrollment/seats to dates
  if (targetSheetProps && typeof targetSheetProps.sheetId === "number") {
    const gid = targetSheetProps.sheetId;
    const totalRows = combinedValues.length;
    const formatRequests = [
      // Plain text (@) for CRN (1), Course Number (3), Section (4), Part of Term (13)
      ...[1, 3, 4, 13].map(colIdx => ({
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 1, endRowIndex: totalRows, startColumnIndex: colIdx, endColumnIndex: colIdx + 1 },
          cell: { userEnteredFormat: { numberFormat: { type: "TEXT", pattern: "@" } } },
          fields: "userEnteredFormat.numberFormat"
        }
      })),
      // Integer number (0) for Credits (8), Current Enrollment (16), Cross-List Enrollment (17), Seats Open (18)
      ...[8, 16, 17, 18].map(colIdx => ({
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 1, endRowIndex: totalRows, startColumnIndex: colIdx, endColumnIndex: colIdx + 1 },
          cell: { userEnteredFormat: { numberFormat: { type: "NUMBER", pattern: "0" } } },
          fields: "userEnteredFormat.numberFormat"
        }
      })),
      // Percent format (0%) for Percent Full (19)
      {
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 1, endRowIndex: totalRows, startColumnIndex: 19, endColumnIndex: 20 },
          cell: { userEnteredFormat: { numberFormat: { type: "PERCENT", pattern: "0%" } } },
          fields: "userEnteredFormat.numberFormat"
        }
      }
    ];

    await client.request({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`,
      method: "POST",
      data: { requests: formatRequests }
    });
  }
}

async function main() {
  const candidateTerms = getCandidateTermCodes();
  console.log(`Checking candidate KCC terms: ${candidateTerms.join(", ")}`);
  await initPortalSession();

  const allRows = [];
  const gatheredTermCodes = [];

  for (const termCode of candidateTerms) {
    let firstSecs;
    try {
      firstSecs = await fetchSubjectSectionObjects(termCode, KCC_SUBJECTS[0]);
    } catch (err) {
      console.log(`Term ${termCode} not active/published (${err.message.split(":")[0]}), skipping.`);
      continue;
    }

    const termSections = [...firstSecs];
    const remainingSubjects = KCC_SUBJECTS.slice(1);

    for (let i = 0; i < remainingSubjects.length; i += 6) {
      const batch = remainingSubjects.slice(i, i + 6);
      const batchResults = await Promise.all(
        batch.map(subj =>
          fetchSubjectSectionObjects(termCode, subj).catch(err => {
            console.warn(`Skipping ${termCode}/${subj}: ${err.message}`);
            return [];
          })
        )
      );
      batchResults.forEach(list => termSections.push(...list));
    }

    if (termSections.length === 0) {
      console.log(`Term ${termCode} returned 0 sections, skipping.`);
      continue;
    }

    reconstructCrossListsForTerm(termSections);

    const xlCount = termSections.filter(s => s.crossListInfo).length;
    const multiInstCount = termSections.filter(s => s.instructors.length > 1).length;
    console.log(
      `Term ${termCode} (${bannerTermToLabel(termCode)}): ${termSections.length} sections, ${xlCount} cross-listed, ${multiInstCount} with 2+ instructors.`
    );

    gatheredTermCodes.push(termCode);
    for (const sec of termSections) {
      allRows.push(sectionToSheetRow(sec));
    }
  }

  console.log(`Writing ${allRows.length} total sections across terms [${gatheredTermCodes.join(", ")}] to Google Sheet...`);
  await writeRowsToGoogleSheet(allRows, gatheredTermCodes);
  console.log("Sync complete.");
}

main().catch(err => {
  console.error("Sync failed:", err.message);
  process.exit(1);
});

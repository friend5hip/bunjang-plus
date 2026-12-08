// Chrome Web Store API v2 무의존성 배포 스크립트
// Google 공식 호스트(oauth2.googleapis.com, chromewebstore.googleapis.com)만 직접 호출합니다.

import { readFileSync } from 'node:fs';

const {
  ZIP_PATH,
  CHROME_PUBLISHER_ID,
  CHROME_EXTENSION_ID,
  CHROME_CLIENT_ID,
  CHROME_CLIENT_SECRET,
  CHROME_REFRESH_TOKEN,
  AUTO_PUBLISH = 'true',
} = process.env;

const requiredEnv = {
  ZIP_PATH,
  CHROME_PUBLISHER_ID,
  CHROME_EXTENSION_ID,
  CHROME_CLIENT_ID,
  CHROME_CLIENT_SECRET,
  CHROME_REFRESH_TOKEN,
};

for (const [key, val] of Object.entries(requiredEnv)) {
  if (!val) {
    console.error(`::error::필수 환경변수가 비어 있습니다: ${key}`);
    process.exit(1);
  }
}

const isInProgress = (state) =>
  state === 'UPLOAD_IN_PROGRESS' || state === 'IN_PROGRESS';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function parseJsonSafe(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
}

async function getAccessToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CHROME_CLIENT_ID,
      client_secret: CHROME_CLIENT_SECRET,
      refresh_token: CHROME_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });

  const data = await parseJsonSafe(res);
  if (!res.ok || !data.access_token) {
    throw new Error(
      `OAuth 토큰 갱신 실패 (HTTP ${res.status}): ${JSON.stringify({
        error: data.error,
        error_description: data.error_description,
      })}`
    );
  }

  // 단기 액세스 토큰도 Actions 로그에서 자동 마스킹
  console.log(`::add-mask::${data.access_token}`);
  return data.access_token;
}

async function uploadPackage(accessToken, itemPath) {
  const zipBuffer = readFileSync(ZIP_PATH);
  const uploadUrl = `https://chromewebstore.googleapis.com/upload/v2/${itemPath}:upload`;

  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/zip',
    },
    body: zipBuffer,
  });

  const data = await parseJsonSafe(res);
  if (!res.ok) {
    throw new Error(`패키지 업로드 실패 (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }

  console.log(
    `[CWS] 업로드 응답: version=${data.crxVersion ?? 'pending'}, state=${data.uploadState}`
  );

  let state = data.uploadState;
  if (isInProgress(state)) {
    const statusUrl = `https://chromewebstore.googleapis.com/v2/${itemPath}:fetchStatus`;
    for (let attempt = 1; attempt <= 12; attempt++) {
      await sleep(5000);
      const statusRes = await fetch(statusUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const statusData = await parseJsonSafe(statusRes);
      if (!statusRes.ok) {
        throw new Error(
          `업로드 상태 조회 실패 (HTTP ${statusRes.status}): ${JSON.stringify(statusData)}`
        );
      }
      state = statusData.lastAsyncUploadState;
      console.log(`[CWS] 비동기 업로드 상태 확인 (${attempt}/12): ${state}`);
      if (!isInProgress(state)) break;
    }
  }

  if (state !== 'SUCCEEDED') {
    throw new Error(`패키지 업로드가 완료되지 않았습니다 (uploadState=${state})`);
  }
}

async function publishItem(accessToken, itemPath) {
  const publishUrl = `https://chromewebstore.googleapis.com/v2/${itemPath}:publish`;
  const res = await fetch(publishUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });

  const data = await parseJsonSafe(res);
  if (!res.ok) {
    throw new Error(`심사 제출 실패 (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }

  console.log(`[CWS] 심사 제출 완료: state=${data.state}`);
  if (data.warningInfo?.warnings?.length) {
    console.log(`[CWS] 참고 경고: ${JSON.stringify(data.warningInfo.warnings)}`);
  }
}

async function main() {
  const itemPath = `publishers/${encodeURIComponent(CHROME_PUBLISHER_ID)}/items/${encodeURIComponent(CHROME_EXTENSION_ID)}`;
  const accessToken = await getAccessToken();

  await uploadPackage(accessToken, itemPath);

  if (AUTO_PUBLISH === 'true') {
    await publishItem(accessToken, itemPath);
  } else {
    console.log('[CWS] auto_publish=false: 드래프트 업로드만 완료했습니다.');
  }
}

main().catch((err) => {
  console.error(`::error::${err.message}`);
  process.exit(1);
});

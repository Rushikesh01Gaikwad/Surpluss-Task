import { NextRequest, NextResponse } from 'next/server';

const RAW_API_INTERNAL_URL =
  process.env.API_INTERNAL_URL || 'http://127.0.0.1:3001';
const API_INTERNAL_URL = RAW_API_INTERNAL_URL.replace(
  /^(https?:\/\/)localhost(?=(:|\/|$))/i,
  '$1127.0.0.1',
);

async function proxyRequest(
  request: NextRequest,
  context: { params: { path: string[] } },
) {
  const targetPath = context.params.path.join('/');
  const search = request.nextUrl.search;
  const targetUrl = `${API_INTERNAL_URL}/${targetPath}${search}`;

  const headers = new Headers();
  const contentType = request.headers.get('content-type');
  if (contentType) {
    headers.set('content-type', contentType);
  }

  const init: RequestInit = {
    method: request.method,
    headers,
    cache: 'no-store',
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.text();
  }

  try {
    const upstream = await fetch(targetUrl, init);
    const body = await upstream.text();
    return new NextResponse(body, {
      status: upstream.status,
      headers: {
        'content-type':
          upstream.headers.get('content-type') || 'application/json',
      },
    });
  } catch (error) {
    const err = error as Error & { cause?: { code?: string; message?: string } };
    return NextResponse.json(
      {
        error: 'Failed to reach backend API',
        targetUrl,
        detail: err.cause?.message || err.cause?.code || err.message,
      },
      { status: 502 },
    );
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;

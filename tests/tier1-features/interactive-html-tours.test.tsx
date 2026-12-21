import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  HOSTED_INTERACTIVE_TOURS,
  isHostedInteractiveTourUrl,
  findHostedInteractiveTour,
  resolvePropertyDigitalTwinUrl,
} from '../../src/lib/3d/interactive-tours';
import { safeTourUrl, tourKind } from '../../src/shared/utils/propertyFormatters';
import Property3DViewer from '../../src/components/Property3DViewer';
import { Experience3DPage } from '../../src/features/experience3d/Experience3DPage';
import { Property } from '../../src/types';

describe('Tier 1 — Hosted Interactive HTML 3D Concept Models', () => {
  it('ships both HTML tours and preview thumbnails in public/tours/', () => {
    const publicDir = path.resolve(process.cwd(), 'public');
    expect(HOSTED_INTERACTIVE_TOURS).toHaveLength(2);
    for (const item of HOSTED_INTERACTIVE_TOURS) {
      expect(fs.existsSync(path.join(publicDir, item.url.replace(/^\/+/, '')))).toBe(true);
      expect(fs.existsSync(path.join(publicDir, item.thumbnailUrl.replace(/^\/+/, '')))).toBe(true);
    }
  });

  it('strictly allowlists /tours/<slug>.html and rejects traversal, query injection, and unsafe schemes', () => {
    expect(isHostedInteractiveTourUrl('/tours/chillout-park-townhouse-3d.html')).toBe(true);
    expect(isHostedInteractiveTourUrl('/tours/apartment-3d.html')).toBe(true);
    expect(safeTourUrl('/tours/chillout-park-townhouse-3d.html')).toBe('/tours/chillout-park-townhouse-3d.html');

    for (const bad of [
      '/tours/../admin.html',
      '/tours/sub/file.html',
      '/tours/file.html?evil=1',
      '/tours/file.html#x',
      'https://evil.example.com/tours/a.html',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      '/other/page.html',
    ]) {
      expect(isHostedInteractiveTourUrl(bad)).toBe(false);
      expect(safeTourUrl(bad)).toBeNull();
    }

    expect(safeTourUrl('https://my.matterport.com/show/?m=abc')).toBe('https://my.matterport.com/show/?m=abc');
  });

  it('resolves Townhouse 3D tour only to the exact matching Chillout Park Townhouse ID', () => {
    expect(resolvePropertyDigitalTwinUrl({ id: 'proper_a135b0a26c184603' })).toBe(
      '/tours/chillout-park-townhouse-3d.html'
    );
    expect(resolvePropertyDigitalTwinUrl({ id: 'proper_880c47791f5f432e' })).toBeUndefined();
    expect(
      resolvePropertyDigitalTwinUrl({
        id: 'proper_a135b0a26c184603',
        digitalTwinUrl: 'https://my.matterport.com/show/?m=override',
      })
    ).toBe('https://my.matterport.com/show/?m=override');
    expect(findHostedInteractiveTour('/tours/apartment-3d.html')?.id).toBe('apartment-3d');

    const baseProp: Property = {
      id: 'proper_a135b0a26c184603',
      title: 'Chillout Park Townhouse',
      location: 'West Cairo',
      price: 16_800_000,
      area: 185,
      bedrooms: 3,
      bathrooms: 1,
      propertyType: 'Townhouse',
      status: 'For Sale',
      isVerified: true,
      imageUrl: '/tours/chillout-park-townhouse-thumb.jpg',
      digitalTwinUrl: '/tours/chillout-park-townhouse-3d.html',
    };
    expect(tourKind(baseProp)).toBe('walkthrough');
  });

  it('renders hosted interactive HTML tour inside a sandboxed iframe with illustrative badge (no 3DGS claim)', () => {
    render(
      <Property3DViewer
        tourUrl="/tours/chillout-park-townhouse-3d.html"
        title="Townhouse 3BR"
        isRtl={false}
        onClose={vi.fn()}
      />
    );

    const iframe = screen.getByTestId('interactive-tour-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('src')).toBe('/tours/chillout-park-townhouse-3d.html');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(screen.getByTestId('level-tag-interactive')).toBeInTheDocument();
    expect(screen.queryByTestId('level-tag-3dgs')).toBeNull();
  });

  it('displays both interactive 3D concept models on Experience3DPage and opens the clicked tour', () => {
    const onOpenInteractiveTour = vi.fn();
    render(
      <Experience3DPage
        properties={[]}
        loading={false}
        onView3D={vi.fn()}
        onOpenInteractiveTour={onOpenInteractiveTour}
        onBrowse={vi.fn()}
        isRtl={false}
      />
    );

    expect(screen.getByText(/Townhouse 3BR — Interactive 3D Concept Model/i)).toBeInTheDocument();
    expect(screen.getByText(/2BR Apartment — Interactive 3D Concept Model/i)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: /Explore 3D model — 2BR Apartment/i })
    );
    expect(onOpenInteractiveTour).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'apartment-3d', url: '/tours/apartment-3d.html' })
    );
  });
});

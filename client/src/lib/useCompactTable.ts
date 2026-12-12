import { useEffect, useState } from 'react';

export function useCompactTable() {
    const [phone, setPhone] = useState(() => Boolean(window.matchMedia?.('(width < 40rem)').matches));
    const [compact, setCompact] = useState(true);
    useEffect(() => {
        const media = window.matchMedia?.('(width < 40rem)');
        if (!media) return;
        const onChange = () => setPhone(media.matches);
        media.addEventListener('change', onChange);
        return () => media.removeEventListener('change', onChange);
    }, []);
    return { phone, compact: phone && compact, setCompact };
}

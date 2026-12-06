import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../utils/api.js";

export function useFavorites(user, onError) {
  const [productIds, setProductIds] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const userIdRef = useRef(null);
  const favoritesRef = useRef([]);
  const generationRef = useRef(0);
  const requestSequenceRef = useRef(0);
  const saveQueueRef = useRef(Promise.resolve());

  useEffect(() => {
    let active = true;
    const generation = ++generationRef.current;
    userIdRef.current = user?.id || null;
    requestSequenceRef.current += 1;

    if (!user) {
      favoritesRef.current = [];
      setProductIds([]);
      setIsLoading(false);
      return () => { active = false; };
    }

    setIsLoading(true);
    apiRequest("favorites")
      .then(({ productIds: savedIds }) => {
        if (!Array.isArray(savedIds)) throw new Error("Сервер вернул некорректный список избранного");
        if (active && generationRef.current === generation) {
          favoritesRef.current = [...new Set(savedIds.filter((id) => typeof id === "string"))];
          setProductIds(favoritesRef.current);
        }
      })
      .catch((error) => {
        if (active && generationRef.current === generation) onError(`Избранное: ${error.message}`);
      })
      .finally(() => {
        if (active && generationRef.current === generation) setIsLoading(false);
      });

    return () => { active = false; };
  }, [user?.id, onError]);

  async function toggleFavorite(productId) {
    const userId = user?.id;
    if (!userId || userIdRef.current !== userId || isLoading) return;

    const generation = generationRef.current;
    const previousIds = favoritesRef.current;
    const nextIds = previousIds.includes(productId)
      ? previousIds.filter((id) => id !== productId)
      : [...previousIds, productId];
    favoritesRef.current = nextIds;
    setProductIds(nextIds);

    const requestSequence = ++requestSequenceRef.current;
    const request = saveQueueRef.current.catch(() => {}).then(() => {
      if (generationRef.current !== generation || userIdRef.current !== userId) return;
      return apiRequest("favorites", {
        method: "PUT",
        body: JSON.stringify({ productIds: nextIds }),
      });
    });
    saveQueueRef.current = request;

    try {
      await request;
    } catch (error) {
      if (generationRef.current === generation && requestSequenceRef.current === requestSequence) {
        favoritesRef.current = previousIds;
        setProductIds(previousIds);
      }
      onError(`Не удалось сохранить избранное: ${error.message}`);
    }
  }

  return { productIds, isLoading, toggleFavorite };
}

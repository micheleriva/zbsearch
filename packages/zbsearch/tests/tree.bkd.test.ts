import { describe, expect, it } from 'vitest'
import { create, insertMultiple, remove, search } from '../src/index.js'
import { BKDTree } from '../src/trees/bkd.js'

const coordinates = [
  {
    name: 'Golden Gate Bridge',
    lat: 37.8207190397588,
    lon: -122.47838916631231
  },
  {
    name: 'Alcatraz Island',
    lat: 37.82900695513881,
    lon: -122.4231989875759
  },
  {
    name: 'Union Square',
    lat: 37.78816576971418,
    lon: -122.4055109069127
  }
]

describe('create', () => {
  it('should create a new, empty tree', async () => {
    const tree = new BKDTree()
    expect(tree.root).toBe(null)
  })
})

describe('insert', () => {
  it('should insert a new node into an empty tree', async () => {
    const tree = new BKDTree()
    const coordinatePoints = coordinates.map(({ lat, lon }) => ({ lat, lon }))

    for (const point of coordinatePoints) {
      tree.insert(point, [])
    }

    // Use the toJSON method to get a serializable representation
    const expectedTree = {
      root: {
        point: {
          lat: 37.8207190397588,
          lon: -122.47838916631231
        },
        docIDs: [],
        left: null,
        right: {
          point: {
            lat: 37.82900695513881,
            lon: -122.4231989875759
          },
          docIDs: [],
          left: {
            point: {
              lat: 37.78816576971418,
              lon: -122.4055109069127
            },
            docIDs: [],
            left: null,
            right: null
          },
          right: null
        }
      }
    }

    expect(tree.toJSON()).toEqual(expectedTree)
  })

  it('should merge docIDs if the point already exists', async () => {
    const tree = new BKDTree()

    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [1])
    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [2])
    tree.insert({ lat: 12.1234243234235, lon: -122.1293 }, [3])

    const docIDs = tree.getDocIDsByCoordinates({
      lat: 37.8207190397588,
      lon: -122.47838916631231
    })

    // Sort the arrays before comparison to handle unordered Sets
    expect(docIDs ? docIDs.sort() : null).toEqual([1, 2])
  })
})

describe('searchByRadius', () => {
  it('should return all points within a given radius', async () => {
    const tree = new BKDTree()
    const coordinatePoints = coordinates.map(({ lat, lon }) => ({ lat, lon }))

    for (const point of coordinatePoints) {
      tree.insert(point, [])
    }

    // Should return the coordinates of the Golden Gate Bridge.
    expect(tree.searchByRadius({ lat: 37.7909625, lon: -122.4700284 }, 5_000, true, null)).toEqual([
      {
        point: {
          lat: 37.8207190397588,
          lon: -122.47838916631231
        },
        docIDs: []
      }
    ])

    // Should return nothing as the center is on the east side.
    expect(tree.searchByRadius({ lat: 42.9195535, lon: -70.9817219 }, 10_000, true, null)).toEqual([])

    // Should return the coordinates of all the California locations as they're outside the radius.
    expect(tree.searchByRadius({ lat: 42.9195535, lon: -70.9817219 }, 10_000, false, null)).toEqual(
      coordinatePoints.map(({ lat, lon }) => ({
        point: {
          lat,
          lon
        },
        docIDs: []
      }))
    )
  })
})

describe('searchInsidePolygon', () => {
  it('should return all points inside a given polygon', async () => {
    const tree = new BKDTree()
    const coordinatePoints = coordinates.map(({ lat, lon }) => ({ lat, lon }))

    for (const point of coordinatePoints) {
      tree.insert(point, [])
    }

    const polygon = [
      {
        lon: -122.5305176,
        lat: 37.8247008
      },
      {
        lon: -122.5212479,
        lat: 37.7253794
      },
      {
        lon: -122.3574829,
        lat: 37.7509009
      },
      {
        lon: -122.3866653,
        lat: 37.8371743
      },
      {
        lon: -122.5305176,
        lat: 37.8247008
      }
    ]

    // Should return the coordinates of the points inside the polygon
    expect(tree.searchByPolygon(polygon, true)).toEqual(
      coordinatePoints.map(({ lat, lon }) => ({
        point: {
          lat,
          lon
        },
        docIDs: []
      }))
    )

    // Should return nothing as all the coordinates are inside the polygon, and the search is not inclusive
    expect(tree.searchByPolygon(polygon, false)).toEqual([])
  })
})

describe('contains', () => {
  it('should return true if the tree contains the given point', async () => {
    const tree = new BKDTree()
    const coordinatePoints = coordinates.map(({ lat, lon }) => ({ lat, lon }))

    for (const point of coordinatePoints) {
      tree.insert(point, [])
    }

    expect(tree.contains({ lat: 37.8207190397588, lon: -122.47838916631231 })).toBe(true)
    expect(tree.contains({ lat: 10.1927374719287, lon: -132.123 })).toBe(false)
  })
})

describe('removeDocByID', () => {
  it('should remove a document from the tree by its ID', async () => {
    const tree = new BKDTree()

    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [1])
    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [2])
    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [3])
    tree.insert({ lat: 10.1923018231231, lon: -102.01823819273723 }, [4])

    tree.removeDocByID({ lat: 37.8207190397588, lon: -122.47838916631231 }, 2)

    const docIDs = tree.getDocIDsByCoordinates({
      lat: 37.8207190397588,
      lon: -122.47838916631231
    })

    expect(docIDs ? docIDs.sort() : null).toEqual([1, 3])
  })

  it("If the node doesn't have any more docIDs, it should remove the node", async () => {
    const tree = new BKDTree()

    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [1])
    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [2])
    tree.insert({ lat: 37.8207190397588, lon: -122.47838916631231 }, [3])
    tree.insert({ lat: 10.1923018231231, lon: -102.01823819273723 }, [4])

    tree.removeDocByID({ lat: 37.8207190397588, lon: -122.47838916631231 }, 1)
    tree.removeDocByID({ lat: 37.8207190397588, lon: -122.47838916631231 }, 2)
    tree.removeDocByID({ lat: 37.8207190397588, lon: -122.47838916631231 }, 3)

    expect(tree.contains({ lat: 37.8207190397588, lon: -122.47838916631231 })).toBe(false)
  })

  it('should keep both subtrees when the removed node has two children', () => {
    const db = create({ schema: { location: 'geopoint' } as const })
    insertMultiple(db, [
      { id: 'root', location: { lon: 0, lat: 0 } },
      { id: 'west', location: { lon: -1, lat: 0 } },
      { id: 'east', location: { lon: 1, lat: 0 } }
    ])

    remove(db, 'root')

    const results = search(db, {
      where: { location: { radius: { coordinates: { lon: 0, lat: 0 }, value: 500, unit: 'km' } } }
    }) as { hits: { id: string }[] }

    expect(results.hits.map(({ id }) => id).sort()).toEqual(['east', 'west'])
  })

  it('should keep the split axes valid when the removed node has a single child', () => {
    const tree = new BKDTree()
    tree.insert({ lon: 0, lat: 0 }, [1])
    tree.insert({ lon: 5, lat: 5 }, [2])
    tree.insert({ lon: 9, lat: 1 }, [3])
    tree.insert({ lon: 1, lat: 9 }, [4])

    tree.removeDocByID({ lon: 0, lat: 0 }, 1)

    expect(idsInBox(tree, 8, 0, 10, 2)).toEqual([3])
    expect(idsInBox(tree, 0, 8, 2, 10)).toEqual([4])
  })

  it('should match a linear scan while points are removed and inserted in random order', () => {
    const random = createRandom(42)
    const coordinate = () => Math.floor(random() * 20)

    for (let round = 0; round < 50; round++) {
      let tree = new BKDTree()
      const points = new Map<number, { lon: number; lat: number }>()
      let nextId = 1

      const insertPoint = () => {
        const point = { lon: coordinate(), lat: coordinate() }
        points.set(nextId, point)
        tree.insert(point, [nextId++])
      }

      for (let i = 0; i < 60; i++) {
        insertPoint()
      }

      while (points.size > 0) {
        const ids = [...points.keys()]
        const id = ids[Math.floor(random() * ids.length)]
        const point = points.get(id)!
        points.delete(id)
        tree.removeDocByID(point, id)

        if (random() < 0.2) {
          insertPoint()
        }
        if (random() < 0.1) {
          tree = BKDTree.fromJSON(JSON.parse(JSON.stringify(tree)))
        }

        const minLon = coordinate() - 0.5
        const minLat = coordinate() - 0.5
        const maxLon = minLon + 8
        const maxLat = minLat + 8
        const expected = [...points]
          .filter(([, { lon, lat }]) => lon > minLon && lon < maxLon && lat > minLat && lat < maxLat)
          .map(([pointId]) => pointId)
          .sort((a, b) => a - b)

        expect(idsInBox(tree, minLon, minLat, maxLon, maxLat)).toEqual(expected)
        for (const [pointId, remaining] of points) {
          expect(tree.getDocIDsByCoordinates(remaining)).toContain(pointId)
        }
      }

      expect(tree.root).toBe(null)
      expect(tree.nodeMap.size).toBe(0)
    }
  })
})

function idsInBox(tree: BKDTree, minLon: number, minLat: number, maxLon: number, maxLat: number): number[] {
  const box = [
    { lon: minLon, lat: minLat },
    { lon: maxLon, lat: minLat },
    { lon: maxLon, lat: maxLat },
    { lon: minLon, lat: maxLat }
  ]

  return tree
    .searchByPolygon(box)
    .flatMap(({ docIDs }) => docIDs)
    .sort((a, b) => a - b)
}

function createRandom(seed: number): () => number {
  let state = seed

  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}
